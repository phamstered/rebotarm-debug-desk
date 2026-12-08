//! Native, cancellable calibration sequencing. All motion uses the existing leased
//! Position/MoveIt path; this module never publishes JointCommand or disables motors.
use crate::{handeye::{capture_work, local_work}, session::{runtime::{Attachment,Runtime},tasks::Owner}, ConnectionProfile};
use serde_json::{json,Value};
use std::{path::{Path,PathBuf},time::{Duration,Instant}};
use tauri::{Manager,State,Webview};

fn directory(app:&tauri::AppHandle,id:&str)->Result<PathBuf,String>{
    if id.is_empty() || id.len()>100 || !id.bytes().all(|b| b.is_ascii_alphanumeric()||b==b'-'){return Err("标定任务编号无效".into())}
    Ok(app.path().app_data_dir().map_err(|e|e.to_string())?.join("handeye-runs").join(id))
}
fn write_json(dir:&Path,name:&str,value:&Value)->Result<(),String>{
    let data=serde_json::to_vec(value).map_err(|e|e.to_string())?;
    if data.len()>120*1024*1024{return Err("标定数据超过 120 MiB，已保留此前样本".into())}
    let tmp=dir.join(format!("{name}.tmp"));
    std::fs::write(&tmp,data).map_err(|e|e.to_string())?;
    std::fs::rename(tmp,dir.join(name)).map_err(|e|e.to_string())
}
fn read_json(dir:&Path,name:&str)->Result<Value,String>{
    let p=dir.join(name);if std::fs::metadata(&p).map_err(|e|e.to_string())?.len()>120*1024*1024{return Err("标定文件过大".into())}
    serde_json::from_slice(&std::fs::read(p).map_err(|e|e.to_string())?).map_err(|e|e.to_string())
}
fn escape(s:&str)->String{s.replace('&',"&amp;").replace('<',"&lt;").replace('>',"&gt;").replace('"',"&quot;")}
fn report(dir:&Path,status:&str,dataset:&Value,result:Option<&Value>)->Result<(),String>{
    let rows=dataset["samples"].as_array().map(|ss|ss.iter().enumerate().map(|(i,s)|format!("<tr><td>{}</td><td>{}</td><td>{}</td><td>{:.3}</td><td>{:.1}%</td></tr>",i+1,if s["role"]=="training"{"训练"}else{"独立复验"},s["detection"]["corners"],s["detection"]["rms_px"].as_f64().unwrap_or(0.),s["detection"]["coverage"].as_f64().unwrap_or(0.)*100.)).collect::<String>()).unwrap_or_default();
    let mut metrics=String::new();
    if let Some(r)=result{for (key,label) in [("training","训练"),("validation","独立复验")]{metrics+=&format!("<p>{label}最大偏差：{:.2} mm / {:.2}°</p>",r[key]["translation_max_m"].as_f64().unwrap_or(0.)*1000.,r[key]["rotation_max_deg"].as_f64().unwrap_or(0.));}}
    let doc=format!("<!doctype html><html lang=zh-CN><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>自动手眼标定报告</title><style>body{{font:16px/1.7 system-ui;max-width:1100px;margin:40px auto;padding:24px;background:#0b1923;color:#e5f2f5}}h1{{color:#8de1d1}}td,th{{border-bottom:1px solid #37515c;padding:10px;text-align:left}}table{{width:100%}}a{{color:#80dacc}}</style><h1>自动手眼标定报告</h1><p>{}</p>{metrics}<p>仅请求 joint1–joint6 的 POS_VEL 轨迹，未下发夹爪目标。候选依据名义 TF 预测整板视野；实际样本通过同步 TF、停稳、角点和重投影检查。碰撞检查以 MoveIt 场景为准。</p><p>验收门槛：训练与独立复验最大偏差均 ≤ 5 mm / 2°，独立复验至少 3 个姿态。未写入生产外参或替换 TF。</p><p><a href='dataset.json'>原始数据集</a> · <a href='origin.json'>起始点与计划</a> · <a href='result.json'>求解结果（完成后）</a></p><table><tr><th>样本</th><th>用途</th><th>角点</th><th>RMS px</th><th>覆盖率</th></tr>{rows}</table></html>",escape(status));
    std::fs::write(dir.join("report.html"),doc).map_err(|e|e.to_string())
}
async fn sample(app:&tauri::AppHandle,profile:&ConnectionProfile,context:&Value,board:&Value)->Result<Value,String>{
    let mut config=context.clone();config["mode"]=json!("capture");config["auto_plan"]=json!(true);
    let c=capture_work(profile.clone(),config).await?;
    let d=local_work(app.clone(), json!({"op":"detect","board":board,"image_png":c["image_png"],"k":c["k"],"d":c["d"],"distortion_model":c["distortion_model"]})).await?;
    Ok(json!({"id":format!("image-{}",c["stamp_ns"].as_str().ok_or("图像缺少时间戳")?),"role":"training","capture":c,"detection":d}))
}
fn source_key(profile:&ConnectionProfile)->String {
    json!([profile.host,profile.ssh_port,profile.username,profile.ros_domain_id,profile.ros_setup_script]).to_string()
}
async fn planning_seed(app:&tauri::AppHandle,profile:&ConnectionProfile,context:&Value,board:&Value,sample:&mut Value,seed:Option<&Value>)->Result<(),String>{
    if !sample["capture"]["eef_to_sensor"].is_null(){return Ok(())}
    let seed=seed.ok_or("相机尚无末端安装 TF；请先导入同一相机的手动标定样本，作为视野预测初值")?;
    if seed["version"]!=1 || seed["context"]!=*context || seed["board"]!=*board || seed["source_key"]!=source_key(profile){return Err("初值数据必须来自同一机器人、相机和标定板配置".into())}
    let samples=seed["samples"].as_array().filter(|s|s.len()<=200).ok_or("初值样本无效")?;
    let mut training=Vec::new();
    for old in samples.iter().filter(|s|s["role"]=="training") {
        for key in ["k","d","width","height","sensor_frame","distortion_model","body_to_sensor"] {
            if old["capture"][key]!=sample["capture"][key]{return Err("初值样本的相机内参或光学变换与当前相机不一致".into())}
        }
        training.push(json!({"robot":old["capture"]["robot"],"target":old["detection"]["target"]}));
    }
    let solved=local_work(app.clone(),json!({"op":"solve","mode":"eye_in_hand","method":"PARK","samples":training,"validation":[]})).await?;
    sample["capture"]["eef_to_sensor"]=solved["transform"].clone();
    sample["capture"]["planning_seed"]=json!("manual_samples_prediction_only");
    Ok(())
}
fn joints(c:&Value)->Result<Vec<f64>,String>{
    let n=c["joints"]["names"].as_array().ok_or("缺少关节反馈")?;let p=c["joints"]["positions"].as_array().ok_or("缺少关节位置")?;
    if n.len()!=p.len(){return Err("关节数组不匹配".into())}
    (1..=6).map(|i|{let name=format!("joint{i}");let indices:Vec<_>=n.iter().enumerate().filter(|(_,v)|v.as_str()==Some(&name)).map(|(i,_)|i).collect();if indices.len()!=1{return Err("六轴反馈缺失或重复".into())}p[indices[0]].as_f64().filter(|v|v.is_finite()).ok_or("关节位置无效".into())}).collect()
}
fn drive_ready(info:&Value,motor:&Value)->Result<(),String>{
    let d=&info["trajectory_drive"];let m=&motor["motor_control"];
    if info["available"]!=true || info["busy"]!=false || info["tcp_pose_supported"]!=true || d["fresh"]!=true || d["ready"]!=true || d["drive_mode"]!="POS_VEL" || d["motion_inhibited"]!=false || d["hold_for_switch"]!=false || !d["motor_speed_limit"].as_f64().is_some_and(|v|v>0. && v<=0.2) {
        return Err(format!("自动标定需要就绪的 POS_VEL Trajectory（速度上限 ≤ 0.2 rad/s）：{}",info["message"].as_str().unwrap_or("驱动状态待确认")))
    }
    let modes=m["control_modes"].as_array().ok_or("缺少实际驱动读回")?;
    if m["fresh"]!=true || m["switching"]!=false || m["fault_code"]!=0 || !m["enabled_joint_mask"].as_u64().is_some_and(|x|x&63==63) || modes.len()!=7 || modes[..6].iter().any(|v|v!="POS_VEL") {return Err("六轴 POS_VEL 模式、使能或无故障读回未通过".into())}
    Ok(())
}
async fn request(hub:&Runtime,a:&Attachment,msg:Value)->Result<Value,String>{
    let reply=hub.request("page-handeye",a,"handeye-auto",msg,Duration::from_secs(5)).await?;
    if reply.metadata["op"]=="error" {return Err(reply.metadata["message"].as_str().unwrap_or("Bridge 错误").into())}
    Ok(reply.metadata)
}
async fn ready(hub:&Runtime,a:&Attachment)->Result<(),String>{
    let info=request(hub,a,json!({"op":"position_motion_info"})).await?;
    let motor=request(hub,a,json!({"op":"motor_capabilities"})).await?;
    drive_ready(&info,&motor)
}
fn terminal(v:&Value,id:&str)->Result<bool,String>{
    if v["command_id"]!=id || v["known"]!=true{return Err("运动结果未知，停止自动标定且不重发".into())}
    if v["terminal"]!=true{return Ok(false)}
    if v["motion_phase"]!="succeeded" || v["motion_state"]["command_id"]!=id || v["motion_state"]["motion_phase"]!="succeeded" {return Err(format!("运动未成功：{}",v["motion_state"]["message"]))}
    Ok(true)
}
fn tcp(matrix:&Value,context:&Value)->Result<Value,String>{
    let m:Vec<f64>=serde_json::from_value(matrix.clone()).map_err(|_|"候选位姿无效")?;
    if m.len()!=16||m.iter().any(|v|!v.is_finite()){return Err("候选位姿无效".into())}
    let (x,y,z,w);let trace=m[0]+m[5]+m[10];
    if trace>0. {let s=(trace+1.).sqrt()*2.;w=0.25*s;x=(m[9]-m[6])/s;y=(m[2]-m[8])/s;z=(m[4]-m[1])/s;}
    else if m[0]>m[5]&&m[0]>m[10]{let s=(1.+m[0]-m[5]-m[10]).sqrt()*2.;w=(m[9]-m[6])/s;x=0.25*s;y=(m[1]+m[4])/s;z=(m[2]+m[8])/s;}
    else if m[5]>m[10]{let s=(1.+m[5]-m[0]-m[10]).sqrt()*2.;w=(m[2]-m[8])/s;x=(m[1]+m[4])/s;y=0.25*s;z=(m[6]+m[9])/s;}
    else {let s=(1.+m[10]-m[0]-m[5]).sqrt()*2.;w=(m[4]-m[1])/s;x=(m[2]+m[8])/s;y=(m[6]+m[9])/s;z=0.25*s;}
    Ok(json!({"frame_id":context["base_frame"],"tcp_link":context["eef_frame"],"position":[m[3],m[7],m[11]],"orientation":[x,y,z,w]}))
}
async fn move_pose(hub:&Runtime,a:&Attachment,id:&str,goal:&Value,context:&Value)->Result<(),String>{
    ready(hub,a).await?;
    let msg=json!({"op":"position_move","command_id":id,"label":"自动标定姿态","confirmation":"ARMED","tcp_pose":tcp(&goal["robot"],context)?,"motion_duration_s":12.0});
    let ack=request(hub,a,msg).await?;
    if ack["command_id"]!=id||ack["accepted"]!=true{return Err(format!("标定运动未受理：{}",ack["message"]))}
    let start=Instant::now();
    loop {
        if start.elapsed()>Duration::from_secs(150){return Err("标定运动超时；请求取消，不重发".into())}
        tokio::time::sleep(Duration::from_millis(250)).await;
        if terminal(&request(hub,a,json!({"op":"position_task_status","command_id":id})).await?,id)? {break}
    }
    // Durable native task completion and Bridge completion are separate conditions.
    let start=Instant::now();
    while hub.tasks.snapshot().is_some(){
        if start.elapsed()>Duration::from_secs(10){return Err("原生任务终态尚未落盘，不启动下一段".into())}
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Ok(())
}
#[tauri::command]
pub async fn handeye_auto_prepare(app:tauri::AppHandle,window:Webview,hub:State<'_,Runtime>,operation_id:String,profile:ConnectionProfile,context:Value,board:Value,seed_dataset:Option<Value>)->Result<Value,String>{
    if context["mode"]!="eye_in_hand" || context["eef_frame"]!="link6" || context["base_frame"]!="base_link" {return Err("自动标定当前支持 base_link / link6 眼在手上六轴模型".into())}
    hub.handeye_attachment(window.label(),&profile)?;
    let dir=directory(&app,&operation_id)?;
    hub.local_tasks.run(&hub.tasks,window.label(),&operation_id,"capture",async{
        let mut s=sample(&app,&profile,&context,&board).await?;
        std::fs::create_dir_all(dir.parent().unwrap()).map_err(|e|e.to_string())?;
        std::fs::create_dir(&dir).map_err(|e|e.to_string())?;
        let mut origin=json!({"profile":profile,"context":context,"board":board,"sample":s});
        write_json(&dir,"origin.json",&origin)?;
        let dataset=json!({"version":1,"board":board,"context":context,"source_key":source_key(&profile),"samples":[]});
        write_json(&dir,"dataset.json",&dataset)?;report(&dir,"起始点已保存；候选待执行，尚未标定",&dataset,None)?;
        let preparation=async {
            planning_seed(&app,&profile,&context,&board,&mut s,seed_dataset.as_ref()).await?;
            local_work(app.clone(),json!({"op":"auto_plan","board":board,"capture":s["capture"],"detection":s["detection"]})).await
        }.await;
        let plan=match preparation {Ok(p)=>p,Err(e)=>{report(&dir,&format!("起始点已保存；规划失败：{e}"),&dataset,None)?;return Err(format!("{e}；起点保存在 {}",dir.display()))}};
        origin["sample"]=s.clone();origin["plan"]=plan.clone();write_json(&dir,"origin.json",&origin)?;
        Ok(json!({"run_id":operation_id,"path":dir.to_string_lossy(),"plan":plan,"joints":joints(&s["capture"])?,"corners":s["detection"]["corners"],"rms_px":s["detection"]["rms_px"],"image_png":s["detection"]["annotated_png"]}))
    }).await
}
#[tauri::command]
pub async fn handeye_auto_run(app:tauri::AppHandle,window:Webview,hub:State<'_,Runtime>,operation_id:String,run_id:String,profile:ConnectionProfile,confirmation:String)->Result<Value,String>{
    if confirmation!="ARMED"{return Err("请确认标定板固定、运动区域安全".into())}
    let a=hub.handeye_attachment(window.label(),&profile)?;
    let _reservation=hub.tasks.automation(Owner{epoch:a.epoch,window:a.window.clone()})?;
    let dir=directory(&app,&run_id)?;let origin=read_json(&dir,"origin.json")?;
    if !crate::session::controller_task::same_profile(&origin["profile"],&serde_json::to_value(&profile).map_err(|e|e.to_string())?){return Err("起始点属于另一机器人连接".into())}
    // A run cannot be restarted/replayed after a partial or unknown outcome.
    std::fs::OpenOptions::new().write(true).create_new(true).open(dir.join("started")).map_err(|_|"此任务已启动过；请保存新的起点，不自动重放旧运动")?;
    let result=hub.local_tasks.run(&hub.tasks,window.label(),&operation_id,"automatic",async{
        ready(&hub,&a).await?;
        let context=&origin["context"];let board=&origin["board"];
        let mut s=sample(&app,&profile,context,board).await?;
        if s["capture"]["eef_to_sensor"].is_null(){s["capture"]["eef_to_sensor"]=origin["sample"]["capture"]["eef_to_sensor"].clone();}
        let old=joints(&origin["sample"]["capture"])?;let current=joints(&s["capture"])?;
        if old.iter().zip(&current).any(|(a,b)|(a-b).abs()>0.01){return Err("已离开保存的起始点，请重新保存起点".into())}
        let plan=local_work(app.clone(),json!({"op":"auto_plan","board":board,"capture":s["capture"],"detection":s["detection"]})).await?;
        let mut dataset=json!({"version":1,"board":board,"context":context,"source_key":source_key(&profile),"samples":[s]});
        write_json(&dir,"dataset.json",&dataset)?;
        write_json(&dir,"executed-plan.json",&plan)?;
        let goals=plan["goals"].as_array().ok_or("候选列表无效")?;
        for (i,g) in goals.iter().enumerate(){
            report(&dir,&format!("执行中：姿态 {}/{}",i+1,goals.len()),&dataset,None)?;
            move_pose(&hub,&a,&format!("{run_id}-{i}"),g,context).await?;
            let mut s=sample(&app,&profile,context,board).await?;s["role"]=g["role"].clone();
            // Do not send previous PNG payloads to the bounded local helper.
            let prior:Vec<_>=dataset["samples"].as_array().unwrap().iter().map(|s|{let mut v=s.clone();v["capture"].as_object_mut().unwrap().remove("image_png");v.as_object_mut().unwrap().remove("detection");v}).collect();
            local_work(app.clone(),json!({"op":"auto_check","board":board,"capture":s["capture"],"detection":s["detection"],"samples":prior})).await?;
            dataset["samples"].as_array_mut().unwrap().push(s);
            write_json(&dir,"dataset.json",&dataset)?;
        }
        let ss=dataset["samples"].as_array().unwrap();
        let select=|role:&str|ss.iter().filter(|s|s["role"]==role).map(|s|json!({"robot":s["capture"]["robot"],"target":s["detection"]["target"]})).collect::<Vec<_>>();
        let solved=local_work(app.clone(),json!({"op":"solve","mode":"eye_in_hand","method":"PARK","samples":select("training"),"validation":select("validation")})).await?;
        write_json(&dir,"result.json",&solved)?;
        report(&dir,if solved["validated"]==true{"标定完成，独立复验通过"}else{"采样和求解完成，独立复验未通过；不可作为已验收外参"},&dataset,Some(&solved))?;
        Ok(json!({"path":dir.to_string_lossy(),"result":solved,"samples":ss.len()}))
    }).await;
    if let Err(ref error)=result{let dataset=read_json(&dir,"dataset.json").unwrap_or(json!({"samples":[]}));let _=report(&dir,&format!("任务停止：{error}。已保留样本；未自动回零或 DISABLE。"),&dataset,None);}
    result
}
#[cfg(test)]
mod tests{
 use super::*;
 #[test]fn identity_quaternion_and_only_arm_tcp(){let p=tcp(&json!([1,0,0,0.1,0,1,0,0.2,0,0,1,0.3,0,0,0,1]),&json!({"base_frame":"base_link","eef_frame":"link6"})).unwrap();assert_eq!(p["orientation"],json!([0.,0.,0.,1.]));assert_eq!(p["tcp_link"],"link6");assert!(p.get("gripper_position").is_none());}
 #[test]fn unknown_or_failed_terminal_never_advances(){assert!(terminal(&json!({"command_id":"a","known":false}),"a").is_err());assert!(terminal(&json!({"command_id":"b","known":true,"terminal":true}),"a").is_err());assert!(terminal(&json!({"command_id":"a","known":true,"terminal":true,"motion_phase":"failed"}),"a").is_err());assert!(!terminal(&json!({"command_id":"a","known":true,"terminal":false}),"a").unwrap());assert!(terminal(&json!({"command_id":"a","known":true,"terminal":true,"motion_phase":"succeeded","motion_state":{"command_id":"a","motion_phase":"succeeded"}}),"a").unwrap());}
 #[test]fn refuses_unverified_or_fast_drive(){assert!(drive_ready(&json!({"available":true}),&json!({})).is_err());let info=json!({"available":true,"busy":false,"tcp_pose_supported":true,"trajectory_drive":{"fresh":true,"ready":true,"drive_mode":"POS_VEL","motion_inhibited":false,"hold_for_switch":false,"motor_speed_limit":0.2}});let motor=json!({"motor_control":{"fresh":true,"switching":false,"fault_code":0,"enabled_joint_mask":63,"control_modes":["POS_VEL","POS_VEL","POS_VEL","POS_VEL","POS_VEL","POS_VEL","MIT"]}});assert!(drive_ready(&info,&motor).is_ok());for field in ["fresh","ready"]{let mut v=info.clone();v["trajectory_drive"][field]=json!(false);assert!(drive_ready(&v,&motor).is_err());}let mut v=info.clone();v["trajectory_drive"]["motor_speed_limit"]=json!(0.5);assert!(drive_ready(&v,&motor).is_err());let mut v=motor.clone();v["motor_control"]["control_modes"][3]=json!("MIT");assert!(drive_ready(&info,&v).is_err());}
}

#[tauri::command]
pub fn handeye_auto_open_report(app:tauri::AppHandle,window:Webview,run_id:String)->Result<(),String>{
    crate::session::local_tasks::authorize(window.label())?;
    let path=directory(&app,&run_id)?.join("report.html");
    if !path.is_file(){return Err("标定报告尚未生成".into())}
    #[cfg(target_os="macos")]
    { std::process::Command::new("open").arg(path).spawn().map_err(|e|e.to_string())?; Ok(()) }
    #[cfg(not(target_os="macos"))]
    { Err(format!("请打开报告：{}",path.display())) }
}
