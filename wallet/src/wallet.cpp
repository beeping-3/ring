#include "wallet.h"
#include "crypto.h"
#include "http.h"
#include <cctype>
#include <cstdlib>
#include <string>

namespace {

constexpr uint64_t kSatoshi = 100000000ULL;

std::string extractJsonString(const std::string& body, const std::string& key) {
    std::string pat = "\"" + key + "\"";
    size_t pos = body.find(pat);
    if (pos == std::string::npos) return {};
    pos = body.find(':', pos + pat.size());
    if (pos == std::string::npos) return {};
    pos = body.find('"', pos + 1);
    if (pos == std::string::npos) return {};
    size_t end = body.find('"', pos + 1);
    if (end == std::string::npos) return {};
    return body.substr(pos + 1, end - pos - 1);
}

uint64_t extractJsonUint64(const std::string& body, const std::string& key) {
    std::string pat = "\"" + key + "\"";
    size_t pos = body.find(pat);
    if (pos == std::string::npos) return 0;
    pos = body.find(':', pos + pat.size());
    if (pos == std::string::npos) return 0;
    pos++;
    while (pos < body.size() && std::isspace(static_cast<unsigned char>(body[pos]))) pos++;
    if (pos < body.size() && body[pos] == '"') {
        size_t end = body.find('"', pos + 1);
        if (end == std::string::npos) return 0;
        return static_cast<uint64_t>(std::strtoull(body.substr(pos + 1, end - pos - 1).c_str(), nullptr, 10));
    }
    size_t end = pos;
    while (end < body.size() && std::isdigit(static_cast<unsigned char>(body[end]))) end++;
    if (end == pos) return 0;
    return static_cast<uint64_t>(std::strtoull(body.substr(pos, end - pos).c_str(), nullptr, 10));
}

}

bool parseAmountToSat(const std::string& input, uint64_t& outSat) {
    std::string s = input;
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front()))) s.erase(s.begin());
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back()))) s.pop_back();
    if (s.empty()) return false;

    size_t dot = s.find('.');
    std::string wholePart = (dot == std::string::npos) ? s : s.substr(0, dot);
    std::string fracPart = (dot == std::string::npos) ? "" : s.substr(dot + 1);
    if (fracPart.size() > 8) return false;
    if (wholePart.empty() && fracPart.empty()) return false;

    for (char c : wholePart) if (!std::isdigit(static_cast<unsigned char>(c))) return false;
    for (char c : fracPart) if (!std::isdigit(static_cast<unsigned char>(c))) return false;

    uint64_t whole = wholePart.empty() ? 0 : static_cast<uint64_t>(std::strtoull(wholePart.c_str(), nullptr, 10));
    while (fracPart.size() < 8) fracPart.push_back('0');
    uint64_t frac = fracPart.empty() ? 0 : static_cast<uint64_t>(std::strtoull(fracPart.c_str(), nullptr, 10));

    if (whole > (UINT64_MAX - frac) / kSatoshi) return false;
    outSat = whole * kSatoshi + frac;
    return outSat > 0;
}

std::string formatSat(uint64_t sat) {
    uint64_t whole = sat / kSatoshi;
    uint64_t frac = sat % kSatoshi;
    std::string f = std::to_string(frac);
    while (f.size() < 8) f.insert(f.begin(), '0');
    while (!f.empty() && f.back() == '0') f.pop_back();
    if (f.empty()) return std::to_string(whole);
    return std::to_string(whole) + "." + f;
}

void walletCreate(WalletState& w) {
    KeyPair kp = generateKeyPair();
    w.pubkey = kp.pubkeyHex;
    w.privkey = kp.privkeyHex;
    w.addr = addressFromPubkey(w.pubkey);
    w.nonce = 0;
    w.balanceSat = 0;
    w.stakedSat = 0;
}

bool walletImport(WalletState& w, const std::string& privkeyHex) {
    std::string pk;
    if (!derivePubkeyFromPrivkey(privkeyHex, pk)) return false;
    w.privkey = privkeyHex;
    w.pubkey = pk;
    w.addr = addressFromPubkey(pk);
    w.nonce = 0;
    w.balanceSat = 0;
    w.stakedSat = 0;
    return true;
}

bool walletRefresh(WalletState& w, const std::string& baseUrl, std::string& outErr) {
    if (w.addr.empty()) {
        outErr = "no address";
        return false;
    }
    HttpResponse r1 = httpGet(baseUrl + "/balance/" + w.addr);
    if (r1.status != 200) {
        outErr = "balance HTTP " + std::to_string(r1.status);
        return false;
    }
    HttpResponse r2 = httpGet(baseUrl + "/nonce/" + w.addr);
    if (r2.status != 200) {
        outErr = "nonce HTTP " + std::to_string(r2.status);
        return false;
    }

    uint64_t bal = extractJsonUint64(r1.body, "balance_sat");
    uint64_t stk = extractJsonUint64(r1.body, "staked_sat");
    uint64_t nonce = extractJsonUint64(r2.body, "nonce");

    w.balanceSat = bal;
    w.stakedSat = stk;
    w.nonce = nonce;
    return true;
}

bool walletSend(const WalletState& snapshot,
                const std::string& baseUrl,
                const std::string& type,
                const std::string& to,
                uint64_t amountSat,
                const std::string& data,
                std::string& outMsg) {
    std::string target = (type == "transfer") ? to : snapshot.addr;
    std::string amountStr = std::to_string(amountSat);
    std::string escData = jsonEscape(data);

    std::string canonical =
        "{\"amount_sat\":\"" + amountStr +
        "\",\"data\":\"" + escData +
        "\",\"from\":\"" + snapshot.addr +
        "\",\"nonce\":" + std::to_string(snapshot.nonce) +
        ",\"pubkey\":\"" + snapshot.pubkey +
        "\",\"to\":\"" + target +
        "\",\"type\":\"" + type + "\"}";

    std::string sig = signMessage(snapshot.privkey, sha256Hex(canonical));
    if (sig.empty()) {
        outMsg = "signing failed";
        return false;
    }

    std::string json =
        "{\"type\":\"" + type +
        "\",\"from\":\"" + snapshot.addr +
        "\",\"to\":\"" + target +
        "\",\"amount_sat\":\"" + amountStr +
        "\",\"data\":\"" + escData +
        "\",\"nonce\":" + std::to_string(snapshot.nonce) +
        ",\"pubkey\":\"" + snapshot.pubkey +
        "\",\"signature\":\"" + sig + "\"}";

    HttpResponse resp = httpPostJson(baseUrl + "/tx", json);
    if (resp.status == 200) {
        outMsg = "TX accepted";
        return true;
    }
    std::string err = extractJsonString(resp.body, "error");
    outMsg = "TX rejected: " + (err.empty() ? ("HTTP " + std::to_string(resp.status)) : err);
    return false;
}
