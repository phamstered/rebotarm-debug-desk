#pragma once
// Included inside namespace handeye after the detector/solver definitions.
// Projection is a visibility prediction from nominal TF, not an occlusion or collision proof.
inline double board_margin(const Board &board, const Json &capture, const cv::Mat &target) {
  auto k=matrix(capture.at("k"),3,3);
  const auto &dj=capture.at("d");
  require(dj.is_array() && (dj.empty() || dj.size()==4 || dj.size()==5 || dj.size()==8 || dj.size()==12 || dj.size()==14), "Unsupported distortion");
  auto d=dj.empty()?cv::Mat():matrix(dj,1,int(dj.size()));
  double width=finite(capture.at("width")), height=finite(capture.at("height"));
  require(width>0 && height>0, "Invalid image dimensions");
  double bw=board.is_charuco?board.x*board.square:(board.x-1)*board.square+board.marker;
  double bh=board.is_charuco?board.y*board.square:(board.y-1)*board.square+board.marker;
  std::vector<cv::Point3f> points;
  // Check the complete outer edges, including distortion between board vertices.
  for(int n=0;n<=20;++n) { float u=float(n/20.0); points.emplace_back(float(bw)*u,0,0); points.emplace_back(float(bw)*u,float(bh),0); points.emplace_back(0,float(bh)*u,0);points.emplace_back(float(bw),float(bh)*u,0); }
  for(auto &p:points) if(target.at<double>(2,0)*p.x+target.at<double>(2,1)*p.y+target.at<double>(2,3)<.08) return -1;
  cv::Mat rv;cv::Rodrigues(target(cv::Rect(0,0,3,3)),rv);
  std::vector<cv::Point2f> pixels;cv::projectPoints(points,rv,target(cv::Rect(3,0,1,3)),k,d,pixels);
  double margin=1;
  for(auto &p:pixels) { if(!std::isfinite(p.x)||!std::isfinite(p.y)) return -1; margin=std::min(margin,std::min({p.x/width,1-p.x/width,p.y/height,1-p.y/height})); }
  return margin;
}
inline void auto_quality(const Board &board,const Json &capture,const Json &detection) {
  require(finite(detection.at("rms_px"))<=.8 && finite(detection.at("max_px"))<=2.5, "Automatic sample reprojection error too high");
  double expected=board.is_charuco?(board.x-1)*(board.y-1):board.x*board.y*4;
  require(finite(detection.at("corners"))>=expected*.7, "Board occlusion: fewer than 70% of corners detected");
  require(finite(detection.at("coverage"))>=.03, "Automatic calibration board coverage below 3%");
  require(board_margin(board,capture,pose(detection.at("target")))>=.025, "Whole board must remain inside image with margin");
}
inline Json auto_plan(const Json &req) {
  Board board(req.at("board"));const auto &c=req.at("capture");const auto &d=req.at("detection");
  auto_quality(board,c,d);
  const auto start=pose(c.at("robot")), e=pose(c.at("eef_to_sensor")), target=pose(d.at("target"));
  const cv::Mat world_board=start*e*target;
  struct Candidate { cv::Mat robot;double margin; };
  std::vector<Candidate> pool;
  // Bounded local orientation search: no planned translation of the end effector.
  for(int x=-1;x<=1;++x)for(int y=-1;y<=1;++y)for(int z=-1;z<=1;++z) {
    if(x==0&&y==0&&z==0)continue;
    for(double deg:{12.,20.,28.}) {
      cv::Mat axis=(cv::Mat_<double>(3,1)<<x,y,z); axis*=deg*CV_PI/180/cv::norm(axis);
      cv::Mat rot;cv::Rodrigues(axis,rot);cv::Mat offset=transform(rot,cv::Mat::zeros(3,1,CV_64F));
      cv::Mat robot=start*offset;cv::Mat prediction=(robot*e).inv()*world_board;
      double margin=board_margin(board,c,prediction);
      if(margin>=.05) pool.push_back({robot,margin});
    }
  }
  Json goals=Json::array();std::vector<cv::Mat> chosen{start};
  for(int i=0;i<19;++i) {
    double best=-1;size_t index=0;
    for(size_t j=0;j<pool.size();++j) {
      double distance=CV_PI;for(auto &p:chosen)distance=std::min(distance,angle(p,pool[j].robot));
      if(distance<6*CV_PI/180)continue;
      double score=distance+.15*pool[j].margin;
      if(score>best){best=score;index=j;}
    }
    if(best<0)break;
    auto selected=pool[index];chosen.push_back(selected.robot);
    goals.push_back({{"robot",array(selected.robot)},{"role",i<15?"training":"validation"},{"margin",selected.margin},{"score",best}});
    pool.erase(pool.begin()+int(index));
  }
  require(goals.size()>=19, "Not enough diverse whole-board poses; move farther from board or improve starting view");
  return {{"goals",goals},{"training_count",16},{"validation_count",4},{"max_rotation_deg",28},{"nominal_tf_only",true}};
}
inline Json auto_check(const Json &req) {
  Board board(req.at("board"));auto &capture=req.at("capture");auto &detection=req.at("detection");auto_quality(board,capture,detection);
  auto robot=pose(capture.at("robot"));
  for(auto &s:req.at("samples")) {
    const auto &old=s.at("capture");
    require(old.at("stamp_ns")!=capture.at("stamp_ns"),"Duplicate source image");
    for(auto key:{"k","d","width","height","sensor_frame","distortion_model","body_to_sensor"}) require(old.at(key)==capture.at(key),"Camera calibration or fixed transform changed");
    require(angle(pose(old.at("robot")),robot)>=5*CV_PI/180,"Measured rotation is too close to an existing pose");
  }
  return {{"accepted",true}};
}
