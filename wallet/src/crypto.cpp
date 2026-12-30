#include "crypto.h"
#include <sstream>
#include <iomanip>
#include <cctype>

static std::string toHex(const unsigned char* data, size_t len) {
    std::ostringstream oss;
    for (size_t i = 0; i < len; ++i)
        oss << std::hex << std::setw(2) << std::setfill('0') << (int)data[i];
    return oss.str();
}

static std::string fromHex(const std::string& hex) {
    std::string out;
    for (size_t i = 0; i < hex.size(); i += 2)
        out.push_back((char)std::stoi(hex.substr(i, 2), nullptr, 16));
    return out;
}

KeyPair generateKeyPair() {
    unsigned char pk[crypto_sign_PUBLICKEYBYTES];
    unsigned char sk[crypto_sign_SECRETKEYBYTES];
    crypto_sign_keypair(pk, sk);
    return { toHex(pk, sizeof(pk)), toHex(sk, sizeof(sk)) };
}

std::string signMessage(const std::string& privkeyHex, const std::string& msg) {
    auto sk = fromHex(privkeyHex);
    unsigned char sig[crypto_sign_BYTES];
    unsigned long long siglen;
    crypto_sign_detached(sig, &siglen,
        (const unsigned char*)msg.data(), msg.size(),
        (const unsigned char*)sk.data());
    return toHex(sig, siglen);
}

std::string sha256Hex(const std::string& data) {
    unsigned char hash[crypto_hash_sha256_BYTES];
    crypto_hash_sha256(hash, (const unsigned char*)data.data(), data.size());
    return toHex(hash, sizeof(hash));
}

std::string addressFromPubkey(const std::string& pubkeyHex) {
    std::string pk = pubkeyHex;
    for (char& c : pk) c = (char)std::tolower((unsigned char)c);
    auto h = sha256Hex(pk);
    return "RNG" + h.substr(0, 40);
}