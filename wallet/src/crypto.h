#pragma once
#include <cstdint>
#include <string>
#include <sodium.h>

struct KeyPair {
    std::string pubkeyHex;
    std::string privkeyHex;
};

KeyPair generateKeyPair();
bool derivePubkeyFromPrivkey(const std::string& privkeyHex, std::string& outPubkeyHex);
std::string signMessage(const std::string& privkeyHex, const std::string& msg);
std::string addressFromPubkey(const std::string& pubkeyHex);
std::string sha256Hex(const std::string& data);
std::string jsonEscape(const std::string& s);
