// Standalone timing of a pre-built gfx950 OPUS MXFP8 blockscale bpreshuffle code object.
// usage: bench <co> <symbol> M N K [iters=500] [warmup=200] [rounds=7] [mode: rand|ones]
#include <hip/hip_runtime.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <random>
#include <vector>

struct kargs_t {
    const void* ptr_a; const void* ptr_b; void* ptr_c;
    int m, n, k, batch;
    int stride_a, stride_b, stride_c;
    int stride_a_batch, stride_b_batch, stride_c_batch;
    const void* ptr_sfa; const void* ptr_sfb;
    int stride_sfa, stride_sfb, stride_sfa_batch, stride_sfb_batch;
};
static_assert(sizeof(kargs_t) == 96, "kargs ABI");

#define CK(x) do { hipError_t e = (x); if (e != hipSuccess) { fprintf(stderr, "HIP error %d (%s) at %s:%d\n", e, hipGetErrorString(e), __FILE__, __LINE__); exit(2); } } while (0)

int main(int argc, char** argv) {
    if (argc < 6) { fprintf(stderr, "usage\n"); return 1; }
    const char* co = argv[1]; const char* sym = argv[2];
    const long M = atol(argv[3]), N = atol(argv[4]), K = atol(argv[5]);
    const int iters = argc > 6 ? atoi(argv[6]) : 500, warm = argc > 7 ? atoi(argv[7]) : 200, rounds = argc > 8 ? atoi(argv[8]) : 7;
    const bool ones = argc > 9 && !strcmp(argv[9], "ones");
    const bool gauss = argc > 9 && !strcmp(argv[9], "gauss");

    hipDeviceProp_t prop; CK(hipGetDeviceProperties(&prop, 0));
    hipModule_t mod; hipFunction_t fn;
    CK(hipModuleLoad(&mod, co)); CK(hipModuleGetFunction(&fn, mod, sym));

    const size_t na = M * K, nb = N * K, nc = M * N, nsa = M * (K / 128), nsb = (N / 128) * (K / 128);
    std::vector<unsigned char> ha(na), hb(nb), hsa(nsa), hsb(nsb);
    std::mt19937 rng(1234);
    if (ones) {            // fp8 e4m3 1.0 = 0x38, e8m0 2^0 = 127: every C element must equal K
        std::fill(ha.begin(), ha.end(), 0x38); std::fill(hb.begin(), hb.end(), 0x38);
        std::fill(hsa.begin(), hsa.end(), 127); std::fill(hsb.begin(), hsb.end(), 127);
    } else if (gauss) {    // N(0,1) values quantized to fp8 e4m3 with one power-of-two E8M0 scale per block (like a quantized tensor)
        std::normal_distribution<float> nd(0.f, 1.f);
        auto enc = [](float v) -> unsigned char {
            unsigned s = v < 0; v = std::fabs(v);
            if (v >= 448.f) return (unsigned char)((s << 7) | 0x7E);
            int e = (int)std::floor(std::log2(std::max(v, 1e-30f)));
            if (e < -6) { int m = (int)std::lround(v * 512.f); return (unsigned char)((s << 7) | (m >= 8 ? 0x08 : m)); }
            int m = (int)std::lround((v / std::ldexp(1.f, e) - 1.f) * 8.f);
            if (m == 8) { m = 0; ++e; }
            return (unsigned char)((s << 7) | ((e + 7) << 3) | m);
        };
        // |x| max over a block is ~3-4: scale 2^-6 maps it to ~200-256, inside the e4m3 range (max 448)
        for (auto& x : ha) x = enc(nd(rng) * 64.f);
        for (auto& x : hb) x = enc(nd(rng) * 64.f);
        std::fill(hsa.begin(), hsa.end(), 127 - 6); std::fill(hsb.begin(), hsb.end(), 127 - 6);
    } else {               // random finite fp8 (exponent field 1..10 -> |x| < 16), random sign; scales 2^-2..2^2
        auto f8 = [&]() { unsigned e = 1 + rng() % 10, m = rng() & 7, s = rng() & 1; return (unsigned char)((s << 7) | (e << 3) | m); };
        for (auto& x : ha) x = f8();
        for (auto& x : hb) x = f8();
        for (auto& x : hsa) x = 125 + rng() % 5;
        for (auto& x : hsb) x = 125 + rng() % 5;
    }
    void *da, *db, *dc, *dsa, *dsb;
    CK(hipMalloc(&da, na)); CK(hipMalloc(&db, nb)); CK(hipMalloc(&dc, nc * 2)); CK(hipMalloc(&dsa, nsa)); CK(hipMalloc(&dsb, nsb));
    CK(hipMemcpy(da, ha.data(), na, hipMemcpyHostToDevice)); CK(hipMemcpy(db, hb.data(), nb, hipMemcpyHostToDevice));
    CK(hipMemcpy(dsa, hsa.data(), nsa, hipMemcpyHostToDevice)); CK(hipMemcpy(dsb, hsb.data(), nsb, hipMemcpyHostToDevice));
    CK(hipMemset(dc, 0xff, nc * 2));

    kargs_t a{};
    a.ptr_a = da; a.ptr_b = db; a.ptr_c = dc; a.m = M; a.n = N; a.k = K; a.batch = 1;
    a.stride_a = K; a.stride_b = K; a.stride_c = N;
    a.stride_a_batch = M * K; a.stride_b_batch = N * K; a.stride_c_batch = (int)((unsigned long)M * N);
    a.ptr_sfa = dsa; a.ptr_sfb = dsb; a.stride_sfa = M; a.stride_sfb = K / 128;
    a.stride_sfa_batch = M * (K / 128); a.stride_sfb_batch = (N / 128) * (K / 128);
    size_t sz = sizeof(a);
    void* extra[] = {HIP_LAUNCH_PARAM_BUFFER_POINTER, &a, HIP_LAUNCH_PARAM_BUFFER_SIZE, &sz, HIP_LAUNCH_PARAM_END};
    const unsigned gx = N / 256, gy = M / 256;
    auto launch = [&]() { CK(hipModuleLaunchKernel(fn, gx, gy, 1, 256, 1, 1, 0, nullptr, nullptr, extra)); };

    launch(); CK(hipDeviceSynchronize());
    {   // sanity on the output
        std::vector<unsigned short> hc(nc);
        CK(hipMemcpy(hc.data(), dc, nc * 2, hipMemcpyDeviceToHost));
        auto bf = [](unsigned short v) { unsigned u = (unsigned)v << 16; float f; memcpy(&f, &u, 4); return f; };
        size_t bad = 0, nan = 0; double mn = 1e30, mx = -1e30;
        for (size_t i = 0; i < nc; ++i) { float f = bf(hc[i]); if (f != f) ++nan; if (ones && f != (float)K) ++bad; mn = std::min(mn, (double)f); mx = std::max(mx, (double)f); }
        printf("device %s, %d CUs | output: min %.4g max %.4g, NaN %zu%s\n", prop.name, prop.multiProcessorCount, mn, mx, nan,
               ones ? (bad ? " | ONES CHECK FAILED" : " | ones check passed (all C == K)") : "");
        if (ones) printf("  mismatches %zu of %zu\n", bad, nc);
    }
    for (int i = 0; i < warm; ++i) launch();
    CK(hipDeviceSynchronize());
    std::vector<double> us;
    for (int r = 0; r < rounds; ++r) {
        auto t0 = std::chrono::steady_clock::now();
        for (int i = 0; i < iters; ++i) launch();
        CK(hipDeviceSynchronize());
        us.push_back(std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - t0).count() / iters);
    }
    std::sort(us.begin(), us.end());
    const double med = us[us.size() / 2], flops = 2.0 * M * N * K;
    printf("%ldx%ldx%ld  us: min %.2f  median %.2f  max %.2f   ->  %.1f TFLOPS (median), %.1f (best)\n", M, N, K, us.front(), med, us.back(),
           flops / med / 1e6, flops / us.front() / 1e6);
    return 0;
}
