#pragma once
#include <string>
#include <vector>
#include <cstdint>

struct Sha256 {
    uint32_t h[8];
    uint64_t totalLen;
    uint8_t buffer[64];
    size_t bufLen;
    void init();
    void update(const uint8_t* data, size_t len);
    void final(uint8_t out[32]);
    static uint32_t rotr(uint32_t x, uint32_t n);
    void transform(const uint8_t* block);
};

std::string sha256Hex(const std::string& data);
std::string bytesToHex(const std::vector<uint8_t>& data);
std::vector<uint8_t> hexToBytes(const std::string& hex);
std::string base64Encode(const std::vector<uint8_t>& data);
std::vector<uint8_t> base64Decode(const std::string& s);
std::string randomHex(size_t bytes);
std::string derivePublicFromPrivate(const std::string& privHex);
std::string deriveAddressFromPublic(const std::string& pubHex);
std::vector<uint8_t> streamXor(const std::vector<uint8_t>& data, const std::string& keyHex);
std::string encryptWithKey(const std::string& plaintext, const std::string& keyHex);
std::string decryptWithKey(const std::string& cipherB64, const std::string& keyHex);
bool isHexString(const std::string& s);