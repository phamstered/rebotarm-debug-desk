#include "easy_debug_bridge/object_clusters_cuda.hpp"

#include <cuda/atomic>
#include <cuda_runtime.h>

#include <cmath>

namespace easy_debug_bridge {
namespace {
constexpr int kMaxPoints = 30000;
constexpr int kBuckets = 65536;
constexpr int kThreads = 128;
constexpr int kMaxVisits = 1024;

struct Grid {
  int failed;
  int heads[kBuckets];
  int next[kMaxPoints];
  int parent[kMaxPoints];
  float4 points[kMaxPoints];
};

// The hash may collide. Each hit is checked in metric space, so collisions
// can add work but cannot create an edge or hide an adjacent cell.
__device__ unsigned bucket(int x, int y, int z) {
  return (x * 73856093u ^ y * 19349663u ^ z * 83492791u) & (kBuckets - 1);
}

__device__ int3 cell(float4 p, float scale) {
  return make_int3(__float2int_rd(p.x * scale), __float2int_rd(p.y * scale), __float2int_rd(p.z * scale));
}

__global__ void index_points(Grid *g, int count, float scale) {
  const int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= count) return;
  g->parent[i] = i;
  const float4 p = g->points[i];
  if (!(fabsf(p.x) <= 4 && fabsf(p.y) <= 4 && fabsf(p.z) <= 4)) {
    atomicExch(&g->failed, 1);
    return;
  }
  const int3 c = cell(p, scale);
  g->next[i] = atomicExch(&g->heads[bucket(c.x, c.y, c.z)], i);
}

// Every parent update points to a smaller index. Path splitting and union
// use atomic accesses even for reads, as edges share endpoints across blocks.
__device__ int read_atomic(int &value) {
  return cuda::atomic_ref<int, cuda::thread_scope_device>(value).load(cuda::memory_order_relaxed);
}

__device__ int root(int *parents, int i) {
  int p = read_atomic(parents[i]);
  while (p != i) {
    const int next = read_atomic(parents[p]);
    if (next != p) atomicCAS(parents + i, p, next);
    i = p;
    p = next;
  }
  return i;
}

__device__ void join(int *parents, int a, int b) {
  while (true) {
    a = root(parents, a);
    b = root(parents, b);
    if (a == b) return;
    const int hi = max(a, b);
    if (atomicCAS(parents + hi, hi, min(a, b)) == hi) return;
  }
}

__global__ void connect_neighbors(Grid *g, int count, float scale, float radius_squared) {
  const int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= count || read_atomic(g->failed)) return;
  const float4 p = g->points[i];
  const int3 c = cell(p, scale);
  int visits = 0;
  for (int z = c.z - 1; z <= c.z + 1; ++z)
    for (int y = c.y - 1; y <= c.y + 1; ++y)
      for (int x = c.x - 1; x <= c.x + 1; ++x) {
        for (int j = g->heads[bucket(x, y, z)]; j >= 0; j = g->next[j]) {
          // Bound pathological density and hash collisions. Never return
          // labels for a frame whose neighborhood search was truncated.
          if (++visits > kMaxVisits) {
            atomicExch(&g->failed, 1);
            return;
          }
          if (j >= i) continue;
          const float4 q = g->points[j];
          const float dx = q.x - p.x, dy = q.y - p.y, dz = q.z - p.z;
          // FLANN radius search uses a strict threshold.
          if (dx * dx + dy * dy + dz * dz < radius_squared) {
            const int a = read_atomic(g->parent[i]), b = read_atomic(g->parent[j]);
            if (a != b) join(g->parent, a, b);
          }
        }
      }
}

__global__ void flatten(Grid *g, int count) {
  const int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i < count && !g->failed) atomicExch(g->parent + i, root(g->parent, i));
}

// A single worker owns a stream and fixed storage for its subscription.
// CUDA errors disable acceleration for this worker. Excessive frame density
// only rejects that frame, with the buffers reset on the next invocation.
struct Workspace {
  Grid *grid = nullptr;
  cudaStream_t stream = nullptr;
  bool ready = false;

  Workspace() {
    ready = cudaStreamCreateWithFlags(&stream, cudaStreamNonBlocking) == cudaSuccess &&
            cudaMalloc(&grid, sizeof(Grid)) == cudaSuccess;
  }
  ~Workspace() {
    if (grid) cudaFree(grid);
    if (stream) cudaStreamDestroy(stream);
  }

  bool enqueue(const float *xyzw, int count, float tolerance, int *labels, int *failed) {
    const int blocks = (count + kThreads - 1) / kThreads;
    // A small margin prevents rounding near cell boundaries from separating
    // neighbors by two cells (|coordinate| <= 4 m, radius >= 5 mm).
    const float scale = .999f / tolerance;
    if (cudaMemsetAsync(&grid->failed, 0, sizeof(int), stream) != cudaSuccess ||
        cudaMemsetAsync(grid->heads, 0xff, sizeof(grid->heads), stream) != cudaSuccess ||
        cudaMemcpyAsync(grid->points, xyzw, count * sizeof(float4), cudaMemcpyHostToDevice, stream) != cudaSuccess)
      return false;
    index_points<<<blocks, kThreads, 0, stream>>>(grid, count, scale);
    if (cudaGetLastError() != cudaSuccess) return false;
    connect_neighbors<<<blocks, kThreads, 0, stream>>>(grid, count, scale, tolerance * tolerance);
    if (cudaGetLastError() != cudaSuccess) return false;
    flatten<<<blocks, kThreads, 0, stream>>>(grid, count);
    return cudaGetLastError() == cudaSuccess &&
           cudaMemcpyAsync(failed, &grid->failed, sizeof(int), cudaMemcpyDeviceToHost, stream) == cudaSuccess &&
           cudaMemcpyAsync(labels, grid->parent, count * sizeof(int), cudaMemcpyDeviceToHost, stream) == cudaSuccess;
  }
};
}  // namespace

bool cuda_cluster_labels(const float *xyzw, std::size_t count, float tolerance, int *labels) noexcept {
  if (!xyzw || !labels || !count || count > kMaxPoints || !(tolerance >= .005f && tolerance <= .05f))
    return false;
  thread_local Workspace ws;
  if (!ws.ready) return false;
  int failed = 0;
  const bool queued = ws.enqueue(xyzw, static_cast<int>(count), tolerance, labels, &failed);
  // Drain queued transfers even on enqueue failure, before releasing host pointers.
  ws.ready = cudaStreamSynchronize(ws.stream) == cudaSuccess && queued;
  return ws.ready && !failed;
}
}  // namespace easy_debug_bridge
