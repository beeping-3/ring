#include "crypto.h"
#include <array>
#include <cctype>
#include <vector>

namespace {

constexpr char kHex[] = "0123456789abcdef";

std::string toHex(const unsigned char* data, size_t len) {
    std::string out;
    out.resize(len * 2);
    for (size_t i = 0; i < len; ++i) {
        out[i * 2] = kHex[(data[i] >> 4) & 0x0F];
        out[i * 2 + 1] = kHex[data[i] & 0x0F];
    }
    return out;
}

int hexVal(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

bool fromHex(const std::string& hex, std::vector<unsigned char>& out) {
    if (hex.size() % 2 != 0) return false;
    out.resize(hex.size() / 2);
    for (size_t i = 0; i < out.size(); ++i) {
        int hi = hexVal(hex[i * 2]);
        int lo = hexVal(hex[i * 2 + 1]);
        if (hi < 0 || lo < 0) return false;
        out[i] = static_cast<unsigned char>((hi << 4) | lo);
    }
    return true;
}

}

KeyPair generateKeyPair() {
    std::array<unsigned char, crypto_sign_PUBLICKEYBYTES> pk{};
    std::array<unsigned char, crypto_sign_SECRETKEYBYTES> sk{};
    crypto_sign_keypair(pk.data(), sk.data());
    KeyPair kp{toHex(pk.data(), pk.size()), toHex(sk.data(), sk.size())};
    sodium_memzero(sk.data(), sk.size());
    return kp;
}

bool derivePubkeyFromPrivkey(const std::string& privkeyHex, std::string& outPubkeyHex) {
    std::vector<unsigned char> sk;
    if (!fromHex(privkeyHex, sk) || sk.size() != crypto_sign_SECRETKEYBYTES) return false;

    std::array<unsigned char, crypto_sign_PUBLICKEYBYTES> pk{};
    int rc = crypto_sign_ed25519_sk_to_pk(pk.data(), sk.data());
    sodium_memzero(sk.data(), sk.size());
    if (rc != 0) return false;

    outPubkeyHex = toHex(pk.data(), pk.size());
    return true;
}

std::string signMessage(const std::string& privkeyHex, const std::string& msg) {
    std::vector<unsigned char> sk;
    if (!fromHex(privkeyHex, sk) || sk.size() != crypto_sign_SECRETKEYBYTES) return {};

    std::array<unsigned char, crypto_sign_BYTES> sig{};
    unsigned long long siglen = 0;
    crypto_sign_detached(
        sig.data(),
        &siglen,
        reinterpret_cast<const unsigned char*>(msg.data()),
        msg.size(),
        sk.data()
    );
    sodium_memzero(sk.data(), sk.size());
    return toHex(sig.data(), static_cast<size_t>(siglen));
}

std::string sha256Hex(const std::string& data) {
    std::array<unsigned char, crypto_hash_sha256_BYTES> hash{};
    crypto_hash_sha256(
        hash.data(),
        reinterpret_cast<const unsigned char*>(data.data()),
        data.size()
    );
    return toHex(hash.data(), hash.size());
}

std::string addressFromPubkey(const std::string& pubkeyHex) {
    std::string lower = pubkeyHex;
    for (char& c : lower) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    std::string h = sha256Hex(lower);
    return "RNG" + h.substr(0, 40);
}

std::string jsonEscape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[7];
                    snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
        }
    }
    return out;
}
