#include "crypto.h"
#include <cstring>
#include <algorithm>
#include <random>
#include <sstream>
#include <iomanip>

uint32_t Sha256::rotr(uint32_t x, uint32_t n) { return (x >> n) | (x << (32 - n)); }

void Sha256::init() {
    h[0] = 0x6a09e667; h[1] = 0xbb67ae85; h[2] = 0x3c6ef372; h[3] = 0xa54ff53a;
    h[4] = 0x510e527f; h[5] = 0x9b05688c; h[6] = 0x1f83d9ab; h[7] = 0x5be0cd19;
    totalLen = 0; bufLen = 0;
}

void Sha256::transform(const uint8_t* block) {
    static const uint32_t K[64] = {
        0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
        0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
        0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
        0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
        0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
        0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
        0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
        0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
    };
    uint32_t w[64];
    for (int i = 0; i < 16; i++) {
        w[i] = ((uint32_t)block[i*4] << 24) | ((uint32_t)block[i*4+1] << 16) |
               ((uint32_t)block[i*4+2] << 8) | (uint32_t)block[i*4+3];
    }
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = rotr(w[i-15],7) ^ rotr(w[i-15],18) ^ (w[i-15] >> 3);
        uint32_t s1 = rotr(w[i-2],17) ^ rotr(w[i-2],19) ^ (w[i-2] >> 10);
        w[i] = w[i-16] + s0 + w[i-7] + s1;
    }
    uint32_t a=h[0],b=h[1],c=h[2],d=h[3],e=h[4],f=h[5],g=h[6],hh=h[7];
    for (int i = 0; i < 64; i++) {
        uint32_t S1 = rotr(e,6) ^ rotr(e,11) ^ rotr(e,25);
        uint32_t ch = (e & f) ^ ((~e) & g);
        uint32_t temp1 = hh + S1 + ch + K[i] + w[i];
        uint32_t S0 = rotr(a,2) ^ rotr(a,13) ^ rotr(a,22);
        uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
        uint32_t temp2 = S0 + maj;
        hh = g; g = f; f = e; e = d + temp1; d = c; c = b; b = a; a = temp1 + temp2;
    }
    h[0]+=a; h[1]+=b; h[2]+=c; h[3]+=d; h[4]+=e; h[5]+=f; h[6]+=g; h[7]+=hh;
}

void Sha256::update(const uint8_t* data, size_t len) {
    totalLen += len;
    while (len > 0) {
        size_t take = std::min(len, (size_t)(64 - bufLen));
        memcpy(buffer + bufLen, data, take);
        bufLen += take;
        data += take;
        len -= take;
        if (bufLen == 64) { transform(buffer); bufLen = 0; }
    }
}

void Sha256::final(uint8_t out[32]) {
    uint64_t bitLen = totalLen * 8;
    uint8_t pad = 0x80;
    update(&pad, 1);
    uint8_t zero = 0;
    while (bufLen != 56) update(&zero, 1);
    uint8_t lenBytes[8];
    for (int i = 7; i >= 0; i--) { lenBytes[i] = bitLen & 0xff; bitLen >>= 8; }
    update(lenBytes, 8);
    for (int i = 0; i < 8; i++) {
        out[i*4] = (h[i] >> 24) & 0xff;
        out[i*4+1] = (h[i] >> 16) & 0xff;
        out[i*4+2] = (h[i] >> 8) & 0xff;
        out[i*4+3] = h[i] & 0xff;
    }
}

std::string sha256Hex(const std::string& data) {
    Sha256 s; s.init();
    s.update((const uint8_t*)data.data(), data.size());
    uint8_t out[32]; s.final(out);
    static const char* hex = "0123456789abcdef";
    std::string result; result.reserve(64);
    for (int i = 0; i < 32; i++) {
        result += hex[out[i] >> 4];
        result += hex[out[i] & 0xf];
    }
    return result;
}

std::string bytesToHex(const std::vector<uint8_t>& data) {
    static const char* hex = "0123456789abcdef";
    std::string result; result.reserve(data.size() * 2);
    for (uint8_t b : data) {
        result += hex[b >> 4];
        result += hex[b & 0xf];
    }
    return result;
}

std::vector<uint8_t> hexToBytes(const std::string& hex) {
    std::vector<uint8_t> result; result.reserve(hex.size() / 2);
    auto val = [](char c) -> uint8_t {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return 0;
    };
    for (size_t i = 0; i + 1 < hex.size(); i += 2)
        result.push_back((val(hex[i]) << 4) | val(hex[i+1]));
    return result;
}

std::string base64Encode(const std::vector<uint8_t>& data) {
    static const char* tbl = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out; int val = 0, valb = -6;
    for (uint8_t c : data) {
        val = (val << 8) + c; valb += 8;
        while (valb >= 0) { out.push_back(tbl[(val >> valb) & 0x3F]); valb -= 6; }
    }
    if (valb > -6) out.push_back(tbl[((val << 8) >> (valb + 8)) & 0x3F]);
    while (out.size() % 4) out.push_back('=');
    return out;
}

std::vector<uint8_t> base64Decode(const std::string& s) {
    static const int T[256] = {
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,62,-1,-1,-1,63,
        52,53,54,55,56,57,58,59,60,61,-1,-1,-1,-1,-1,-1,
        -1,0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,
        15,16,17,18,19,20,21,22,23,24,25,-1,-1,-1,-1,-1,
        -1,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,
        41,42,43,44,45,46,47,48,49,50,51,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1
    };
    std::vector<uint8_t> out; int val = 0, valb = -8;
    for (char c : s) {
        if (T[(uint8_t)c] == -1) break;
        val = (val << 6) + T[(uint8_t)c]; valb += 6;
        if (valb >= 0) { out.push_back((val >> valb) & 0xFF); valb -= 8; }
    }
    return out;
}

std::string randomHex(size_t bytes) {
    std::vector<uint8_t> buf(bytes);
    std::random_device rd;
    std::mt19937_64 gen(rd());
    std::uniform_int_distribution<int> dist(0, 255);
    for (auto& b : buf) b = (uint8_t)dist(gen);
    return bytesToHex(buf);
}

std::string derivePublicFromPrivate(const std::string& privHex) {
    return sha256Hex("pub:" + privHex);
}

std::string deriveAddressFromPublic(const std::string& pubHex) {
    return "rng1" + sha256Hex("addr:" + pubHex).substr(0, 38);
}

std::vector<uint8_t> streamXor(const std::vector<uint8_t>& data, const std::string& keyHex) {
    std::vector<uint8_t> out(data.size());
    size_t pos = 0; uint64_t counter = 0;
    while (pos < data.size()) {
        std::string block = sha256Hex(keyHex + ":" + std::to_string(counter));
        std::vector<uint8_t> kb = hexToBytes(block);
        for (size_t i = 0; i < kb.size() && pos < data.size(); i++) {
            out[pos] = data[pos] ^ kb[i]; pos++;
        }
        counter++;
    }
    return out;
}

std::string encryptWithKey(const std::string& plaintext, const std::string& keyHex) {
    std::vector<uint8_t> data(plaintext.begin(), plaintext.end());
    return base64Encode(streamXor(data, keyHex));
}

std::string decryptWithKey(const std::string& cipherB64, const std::string& keyHex) {
    std::vector<uint8_t> enc = base64Decode(cipherB64);
    std::vector<uint8_t> dec = streamXor(enc, keyHex);
    return std::string(dec.begin(), dec.end());
}

bool isHexString(const std::string& s) {
    if (s.empty()) return false;
    for (char c : s)
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')))
            return false;
    return true;
}