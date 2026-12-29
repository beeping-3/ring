#pragma once
#include <cstdint>
#include <cstddef>
#include <cstring>
#include <openssl/sha.h>

inline void RngHash(const void* input, size_t len, void* output) {
    uint8_t state[32];
    SHA256((const uint8_t*)input, len, state);

    uint64_t s[4];
    std::memcpy(s, state, 32);

    uint64_t cache[4096];
    for (uint64_t i = 0; i < 4096; ++i) {
        cache[i] = (s[i & 3] ^ i) * 6364136223846793005ULL + 1ULL;
    }

    uint64_t acc = s[0];
    for (uint64_t i = 0; i < 1024; ++i) {
        uint64_t idx = (acc ^ s[i & 3]) & 4095ULL;
        if (cache[idx] & 1ULL) {
            acc = (acc << 7) | (acc >> 57);
        }
        acc ^= cache[idx] * 0x9E3779B97F4A7C15ULL;
        cache[idx] = acc;
    }

    s[0] ^= acc;
    std::memcpy(state, s, 32);
    SHA256(state, 32, (uint8_t*)output);
}

#pragma pack(push, 1)
struct BlockHeader {
    int32_t nVersion;
    uint8_t hashPrevBlock[32];
    uint8_t hashMerkleRoot[32];
    uint32_t nTime;
    uint32_t nBits;
    uint32_t nNonce;
};
#pragma pack(pop)

inline void RngHashHeader(const BlockHeader* h, void* output) {
    RngHash(h, 80, output);
}