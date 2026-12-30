#pragma once
#include <string>
#include <sodium.h>

struct KeyPair {
    std::string pubkeyHex;
    std::string privkeyHex;
};

KeyPair generateKeyPair();
std::string signMessage(const std::string& privkeyHex, const std::string& msg);
std::string addressFromPubkey(const std::string& pubkeyHex);
std::string sha256Hex(const std::string& data);