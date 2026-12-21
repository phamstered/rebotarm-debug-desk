#include "easy_debug_bridge/fastsam_engine.hpp"

#include <stdexcept>

#ifdef EASY_DEBUG_HAS_FASTSAM
#include <NvInferRuntime.h>
#include <cuda_runtime_api.h>
#include <opencv2/imgproc.hpp>

#include <cstdio>
#include <exception>
#include <filesystem>
#include <fstream>
#include <memory>
#include <mutex>
#include <type_traits>
#endif

namespace easy_debug_bridge {
#ifndef EASY_DEBUG_HAS_FASTSAM
bool fastsam_supported() { return false; }

std::shared_ptr<FastSamSession> fastsam_session() { return {}; }

std::vector<FastSamMask> fastsam_infer(FastSamSession&, const std::string&, const DownsampledImage&, float) {
  throw std::runtime_error("FastSAM requires a Bridge built with TensorRT 10");
}
#else
namespace {
using namespace nvinfer1;

struct Logger : ILogger {
  void log(Severity severity, const char* message) noexcept override {
    if (severity <= Severity::kERROR) std::fprintf(stderr, "FastSAM TensorRT: %s\n", message);
  }
};

void check_cuda(cudaError_t status) {
  if (status != cudaSuccess) throw std::runtime_error(std::string("FastSAM CUDA: ") + cudaGetErrorString(status));
}

// Bind once. Reuse page-locked buffers for asynchronous copies on this stream.
struct Tensor {
  std::unique_ptr<float, decltype(&cudaFreeHost)> host{nullptr, cudaFreeHost};
  std::unique_ptr<void, decltype(&cudaFree)> device{nullptr, cudaFree};
  size_t bytes = 0;

  void bind(IExecutionContext& context, const char* name, size_t count) {
    bytes = count * sizeof(float);
    void* ptr = nullptr;
    check_cuda(cudaMallocHost(&ptr, bytes));
    host.reset(static_cast<float*>(ptr));
    check_cuda(cudaMalloc(&ptr, bytes));
    device.reset(ptr);
    if (!context.setTensorAddress(name, ptr)) throw std::runtime_error("FastSAM tensor binding failed");
  }

  void download(cudaStream_t stream) {
    check_cuda(cudaMemcpyAsync(host.get(), device.get(), bytes, cudaMemcpyDeviceToHost, stream));
  }
};

struct Engine {
  Logger logger;
  std::unique_ptr<IRuntime> runtime;
  std::unique_ptr<ICudaEngine> engine;
  std::unique_ptr<IExecutionContext> context;
  std::unique_ptr<std::remove_pointer_t<cudaStream_t>, decltype(&cudaStreamDestroy)> stream{nullptr,
                                                                                            cudaStreamDestroy};
  Tensor image, detections, prototypes;
  int side = 0;

  explicit Engine(const std::string& path) {
    const auto size = std::filesystem::file_size(path);
    if (!size || size > 512 * 1024 * 1024) throw std::runtime_error("Invalid FastSAM engine size");
    std::vector<char> plan(size);
    if (!std::ifstream(path, std::ios::binary).read(plan.data(), size))
      throw std::runtime_error("Cannot read FastSAM engine");
    runtime.reset(createInferRuntime(logger));
    if (!runtime) throw std::runtime_error("FastSAM TensorRT runtime unavailable");
    engine.reset(runtime->deserializeCudaEngine(plan.data(), size));
    if (!engine) throw std::runtime_error("Cannot deserialize FastSAM TensorRT engine");
    // Raw single-class segmentation heads, no NMS plugin. Identify outputs
    // by shape, since their names and binding order can differ by exporter.
    const char *input = nullptr, *boxes = nullptr, *masks = nullptr;
    if (engine->getNbIOTensors() != 3) throw std::runtime_error("Expected three FastSAM tensors");
    for (int i = 0; i < 3; ++i) {
      const auto* name = engine->getIOTensorName(i);
      if (!name || engine->getTensorDataType(name) != DataType::kFLOAT ||
          engine->getTensorFormat(name) != TensorFormat::kLINEAR ||
          engine->getTensorLocation(name) != TensorLocation::kDEVICE)
        throw std::runtime_error("FastSAM requires linear FP32 I/O on GPU");
      const auto mode = engine->getTensorIOMode(name);
      const auto shape = engine->getTensorShape(name);
      if (mode == TensorIOMode::kINPUT && shape.nbDims == 4 && shape.d[0] == 1 && shape.d[1] == 3 &&
          shape.d[2] == shape.d[3] && shape.d[2] >= 32 && shape.d[2] <= 2048 && shape.d[2] % 32 == 0) {
        input = name;
        side = static_cast<int>(shape.d[2]);
      } else if (mode == TensorIOMode::kOUTPUT && shape.nbDims == 3 && shape.d[0] == 1 && shape.d[1] == 37) {
        boxes = name;
      } else if (mode == TensorIOMode::kOUTPUT && shape.nbDims == 4 && shape.d[0] == 1 && shape.d[1] == 32 &&
                 shape.d[2] == shape.d[3]) {
        masks = name;
      }
    }
    const int anchors = (side / 32) * (side / 32) * 21;
    if (!input || !boxes || !masks || engine->getTensorShape(boxes).d[2] != anchors ||
        engine->getTensorShape(masks).d[2] != side / 4)
      throw std::runtime_error("Invalid static FastSAM input or output shapes");
    context.reset(engine->createExecutionContext());
    if (!context) throw std::runtime_error("FastSAM execution context unavailable");
    cudaStream_t s = nullptr;
    check_cuda(cudaStreamCreateWithFlags(&s, cudaStreamNonBlocking));
    stream.reset(s);
    image.bind(*context, input, 3 * side * side);
    detections.bind(*context, boxes, 37 * anchors);
    prototypes.bind(*context, masks, 32 * (side / 4) * (side / 4));
  }

  ~Engine() {
    // Drain queued work before freeing buffers if an enqueue/copy failed.
    if (stream) cudaStreamSynchronize(stream.get());
  }

  std::vector<FastSamMask> infer(const DownsampledImage& rgb, bool bgr, float confidence) {
    const auto roi = fastsam_letterbox(side, rgb.width, rgb.height);
    const cv::Mat frame(rgb.height, rgb.width, CV_8UC3, const_cast<uint8_t*>(rgb.data.data()), rgb.step);
    cv::Mat scaled;
    cv::resize(frame, scaled, cv::Size(roi.width, roi.height), 0., 0., cv::INTER_LINEAR);
    const int plane = side * side;
    auto* data = image.host.get();
    std::fill_n(data, 3 * plane, 114.f / 255.f);
    for (int y = 0; y < roi.height; ++y) {
      const auto* row = scaled.ptr<cv::Vec3b>(y);
      for (int x = 0; x < roi.width; ++x) {
        const int idx = (y + roi.y) * side + x + roi.x;
        data[idx] = row[x][bgr ? 2 : 0] / 255.f;
        data[idx + plane] = row[x][1] / 255.f;
        data[idx + 2 * plane] = row[x][bgr ? 0 : 2] / 255.f;
      }
    }
    const auto s = stream.get();
    check_cuda(cudaMemcpyAsync(image.device.get(), data, image.bytes, cudaMemcpyHostToDevice, s));
    if (!context->enqueueV3(s)) throw std::runtime_error("FastSAM inference enqueue failed");
    detections.download(s);
    prototypes.download(s);
    check_cuda(cudaStreamSynchronize(s));
    return decode_fastsam(detections.host.get(), prototypes.host.get(), side, rgb.width, rgb.height, confidence);
  }
};
}  // namespace

bool fastsam_supported() { return true; }

struct FastSamSession {
  std::timed_mutex mutex;
  std::unique_ptr<Engine> engine;
  std::string loaded_path;
  std::filesystem::file_time_type version{};
  std::exception_ptr failure;
  std::chrono::steady_clock::time_point retry{};
};

std::shared_ptr<FastSamSession> fastsam_session() {
  // The last subscription/job must release GPU resources before CUDA's
  // process shutdown handlers run. The factory never owns the engine.
  static std::mutex mutex;
  static std::weak_ptr<FastSamSession> current;
  std::lock_guard<std::mutex> lock(mutex);
  if (auto session = current.lock()) return session;
  auto session = std::make_shared<FastSamSession>();
  current = session;
  return session;
}

std::vector<FastSamMask> fastsam_infer(FastSamSession& session, const std::string& path,
                                       const DownsampledImage& rgb, float confidence) {
  std::string encoding = rgb.encoding;
  for (char& c : encoding) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  if ((encoding != "rgb8" && encoding != "bgr8") || !rgb.width || !rgb.height || rgb.width > 4096 ||
      rgb.height > 4096 || rgb.step < 3 * rgb.width || rgb.data.size() < size_t(rgb.step) * rgb.height)
    throw std::invalid_argument("FastSAM expects a complete RGB8 or BGR8 frame");

  // Share one context across subscriptions to bound GPU memory. Leave
  // most of the shortest frame budget (100 ms) for this frame's own work.
  std::unique_lock<std::timed_mutex> lock(session.mutex, std::chrono::milliseconds(40));
  if (!lock) throw std::runtime_error("FastSAM busy");
  if (!std::filesystem::is_regular_file(path)) throw std::runtime_error("FastSAM engine unavailable");
  const auto modified = std::filesystem::last_write_time(path);
  if (session.loaded_path != path || session.version != modified) {
    session.engine.reset();
    session.loaded_path = path;
    session.version = modified;
    session.failure = nullptr;
  }
  if (session.failure && std::chrono::steady_clock::now() < session.retry)
    std::rethrow_exception(session.failure);
  try {
    if (!session.engine) session.engine = std::make_unique<Engine>(path);
    session.failure = nullptr;
    return session.engine->infer(rgb, encoding == "bgr8", confidence);
  } catch (...) {
    session.engine.reset();
    session.failure = std::current_exception();
    session.retry = std::chrono::steady_clock::now() + std::chrono::seconds(10);
    throw;
  }
}
#endif
}  // namespace easy_debug_bridge
