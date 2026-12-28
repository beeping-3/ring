#include "chain.h"
#include "net.h"
#include "crypto.h"
#include "wallet.h"
#include <sstream>
#include <ctime>
#include <cstdlib>
#include <set>
#include <cmath>
#include <algorithm>

static std::string jsonGetField(const std::string& obj, const std::string& key) {
    std::string pat = "\"" + key + "\":";
    size_t p = obj.find(pat);
    if (p == std::string::npos) return "";
    p += pat.size();
    while (p < obj.size() && (obj[p] == ' ' || obj[p] == '\t')) p++;
    if (p >= obj.size()) return "";
    if (obj[p] == '"') {
        p++; std::string val;
        while (p < obj.size() && obj[p] != '"') {
            if (obj[p] == '\\' && p + 1 < obj.size()) {
                p++;
                if (obj[p] == 'n') val += '\n';
                else if (obj[p] == 't') val += '\t';
                else if (obj[p] == 'r') val += '\r';
                else val += obj[p];
            } else val += obj[p];
            p++;
        }
        return val;
    } else {
        std::string val;
        while (p < obj.size() && obj[p] != ',' && obj[p] != '}' && obj[p] != ']') {
            val += obj[p]; p++;
        }
        return val;
    }
}

static std::vector<std::string> splitJsonObjects(const std::string& arr) {
    std::vector<std::string> out;
    size_t i = 0;
    while (i < arr.size()) {
        size_t s = arr.find('{', i);
        if (s == std::string::npos) break;
        int d = 1; size_t j = s + 1;
        while (j < arr.size() && d > 0) {
            if (arr[j] == '{') d++;
            else if (arr[j] == '}') d--;
            if (d == 0) break;
            j++;
        }
        out.push_back(arr.substr(s, j - s + 1));
        i = j + 1;
    }
    return out;
}

std::vector<CoinLayer> fetchCoinHistory(const std::string& coinId) {
    std::vector<CoinLayer> layers;
    HttpResult r = httpRequest("GET", gNodeUrl + "/api/coin/" + urlEncode(coinId));
    if (r.status != 200) return layers;
    std::string body = r.body;
    size_t pos = body.find("\"history\":[");
    if (pos == std::string::npos) return layers;
    pos += 11;
    int depth = 1; size_t start = pos;
    while (pos < body.size() && depth > 0) {
        if (body[pos] == '{') depth++;
        else if (body[pos] == '}') depth--;
        if (depth == 0) break;
        pos++;
    }
    std::string histStr = body.substr(start, pos - start);
    for (auto& obj : splitJsonObjects(histStr)) {
        CoinLayer layer;
        layer.index = atoi(jsonGetField(obj, "index").c_str());
        layer.type = jsonGetField(obj, "type");
        layer.timestamp = jsonGetField(obj, "timestamp");
        layer.title = jsonGetField(obj, "title");
        layer.encryptedData = jsonGetField(obj, "encryptedData");
        layer.encryptedCoinKey = jsonGetField(obj, "encryptedCoinKey");
        layer.from = jsonGetField(obj, "from");
        layer.to = jsonGetField(obj, "to");
        layers.push_back(layer);
    }
    return layers;
}

int getNextIndex() {
    HttpResult r = httpRequest("GET", gNodeUrl + "/api/network");
    if (r.status != 200) return -1;
    size_t pos = r.body.find("\"blockCount\":");
    if (pos == std::string::npos) return -1;
    pos += 13;
    return atoi(r.body.substr(pos).c_str());
}

std::string getLastHashFromChain() {
    HttpResult r = httpRequest("GET", gNodeUrl + "/api/network");
    if (r.status != 200) return std::string(64, '0');
    if (getNextIndex() <= 0) return std::string(64, '0');
    std::string body = r.body;
    std::string lastHash = std::string(64, '0');
    size_t searchPos = 0;
    while (true) {
        size_t p = body.find("\"hash\":\"", searchPos);
        if (p == std::string::npos) break;
        p += 8;
        size_t e = body.find("\"", p);
        if (e == std::string::npos) break;
        lastHash = body.substr(p, e - p);
        searchPos = e;
    }
    return lastHash;
}

std::string buildSignPayload(int index, long long timestamp, const std::string& type,
    const std::string& coinId, const std::string& title, const std::string& encData,
    const std::string& encKey, int sizeBytes, const std::string& from,
    const std::string& to, const std::string& prevHash) {
    std::ostringstream oss;
    oss << "{\"index\":" << index << ",\"timestamp\":" << timestamp
        << ",\"type\":\"" << type << "\",\"coinId\":\"" << coinId
        << "\",\"title\":\"" << title << "\",\"encryptedData\":\"" << encData
        << "\",\"encryptedCoinKey\":\"" << encKey << "\",\"sizeBytes\":" << sizeBytes
        << ",\"from\":\"" << from << "\",\"to\":\"" << to
        << "\",\"prevHash\":\"" << prevHash << "\"}";
    return oss.str();
}

bool sendTransaction(int index, long long timestamp, const std::string& type,
    const std::string& coinId, const std::string& title, const std::string& encData,
    const std::string& encKey, int sizeBytes, const std::string& from,
    const std::string& to, const std::string& prevHash) {
    std::string payload = buildSignPayload(index, timestamp, type, coinId, title, encData, encKey, sizeBytes, from, to, prevHash);
    std::string sig = sha256Hex("sigpub:" + gWallet.address + ":" + payload);
    std::string hash = sha256Hex(payload);
    std::ostringstream tx;
    tx << "{\"index\":" << index << ",\"timestamp\":" << timestamp
       << ",\"type\":\"" << type << "\",\"coinId\":\"" << coinId
       << "\",\"title\":\"" << jsonEscape(title) << "\",\"encryptedData\":\"" << jsonEscape(encData)
       << "\",\"encryptedCoinKey\":\"" << jsonEscape(encKey) << "\",\"sizeBytes\":" << sizeBytes
       << ",\"from\":\"" << from << "\",\"to\":\"" << to
       << "\",\"prevHash\":\"" << prevHash << "\",\"hash\":\"" << hash
       << "\",\"signature\":\"" << sig << "\"}";
    HttpResult r = httpRequest("POST", gNodeUrl + "/api/tx", tx.str());
    return r.status == 200;
}

bool mintCoin(const std::string& title, const std::string& secretContent,
    std::string& outCoinId, std::string& outError) {
    int nextIndex = getNextIndex();
    if (nextIndex < 0) { outError = "cannot connect to server"; return false; }
    std::string prevHash = getLastHashFromChain();
    std::string csk = randomHex(32);
    outCoinId = "coin1" + sha256Hex(csk + gWallet.address + std::to_string(time(nullptr))).substr(0, 32);
    std::string encData = encryptWithKey(secretContent, csk);
    std::string encKey = encryptWithKey(csk, gWallet.address);
    long long ts = (long long)time(nullptr) * 1000;
    int sizeBytes = (int)secretContent.size();
    bool ok = sendTransaction(nextIndex, ts, "MINT", outCoinId, title, encData, encKey, sizeBytes,
                              gWallet.address, gWallet.address, prevHash);
    if (!ok) { outError = "server rejected mint"; return false; }
    logLine("[CRYPTO]", "Coin minted: " + outCoinId + " layers=1 size=" + std::to_string(sizeBytes));
    return true;
}

bool transferCoin(const std::string& coinId, const std::string& recipientAddr,
    const std::string& newSecret, const std::string& newTitle, std::string& outError) {
    std::vector<CoinLayer> hist = fetchCoinHistory(coinId);
    if (hist.empty()) { outError = "coin not found"; return false; }
    std::string csk; bool foundCsk = false;
    for (auto& layer : hist) {
        if (layer.to == gWallet.address) {
            std::string dec = decryptWithKey(layer.encryptedCoinKey, gWallet.address);
            if (dec.size() == 64 && isHexString(dec)) { csk = dec; foundCsk = true; break; }
        }
    }
    if (!foundCsk) { outError = "cannot unwrap coin key"; return false; }
    int nextIndex = getNextIndex();
    if (nextIndex < 0) { outError = "cannot get next index"; return false; }
    std::string prevHash = getLastHashFromChain();
    std::string newEncData = encryptWithKey(newSecret, csk);
    std::string newEncKey = encryptWithKey(csk, recipientAddr);
    long long ts = (long long)time(nullptr) * 1000;
    int sizeBytes = (int)newSecret.size();
    bool ok = sendTransaction(nextIndex, ts, "TRANSFER", coinId, newTitle, newEncData, newEncKey, sizeBytes,
                              gWallet.address, recipientAddr, prevHash);
    if (!ok) { outError = "server rejected transfer"; return false; }
    logLine("[CRYPTO]", "Transferred coin " + coinId + " to " + recipientAddr);
    return true;
}

bool decryptCoinLayers(const std::string& coinId,
    std::vector<std::pair<std::string,std::string>>& outLayers, std::string& outError) {
    std::vector<CoinLayer> hist = fetchCoinHistory(coinId);
    if (hist.empty()) { outError = "coin not found"; return false; }
    std::string csk; bool foundCsk = false;
    for (auto& layer : hist) {
        if (layer.to == gWallet.address) {
            std::string dec = decryptWithKey(layer.encryptedCoinKey, gWallet.address);
            if (dec.size() == 64 && isHexString(dec)) { csk = dec; foundCsk = true; break; }
        }
    }
    if (!foundCsk) { outError = "not owner or cannot unwrap key"; return false; }
    for (auto& layer : hist) {
        std::string plain = decryptWithKey(layer.encryptedData, csk);
        outLayers.push_back({layer.title, plain});
    }
    return true;
}

std::string buildNetworkJson() {
    HttpResult r = httpRequest("GET", gNodeUrl + "/api/network");
    if (r.status != 200) return "{\"error\":\"offline\"}";
    return r.body;
}

std::string buildMyCoinsJson() {
    HttpResult r = httpRequest("GET", gNodeUrl + "/api/network");
    if (r.status != 200) return "{\"error\":\"offline\",\"coins\":[]}";
    std::string body = r.body;
    size_t coinsPos = body.find("\"coins\":[");
    if (coinsPos == std::string::npos) return "{\"coins\":[]}";
    std::ostringstream out;
    out << "{\"myAddress\":\"" << jsonEscape(gWallet.address) << "\",\"coins\":[";
    std::string arr = body.substr(coinsPos + 9);
    bool first = true;
    for (auto& obj : splitJsonObjects(arr)) {
        std::string owner = jsonGetField(obj, "currentOwner");
        if (owner == gWallet.address) {
            if (!first) out << ",";
            first = false;
            out << obj;
        }
    }
    out << "]}";
    return out.str();
}

std::string buildCoinDetailJson(const std::string& coinId) {
    HttpResult r = httpRequest("GET", gNodeUrl + "/api/coin/" + urlEncode(coinId));
    if (r.status != 200) return "{\"error\":\"not found\"}";
    return r.body;
}

std::string buildOpenJson(const std::string& coinId) {
    std::vector<std::pair<std::string,std::string>> layers;
    std::string err;
    if (!decryptCoinLayers(coinId, layers, err))
        return "{\"ok\":false,\"error\":\"" + jsonEscape(err) + "\"}";
    std::ostringstream out;
    out << "{\"ok\":true,\"coinId\":\"" << jsonEscape(coinId) << "\",\"layers\":[";
    for (size_t i = 0; i < layers.size(); i++) {
        if (i > 0) out << ",";
        out << "{\"title\":\"" << jsonEscape(layers[i].first) << "\",\"content\":\"" << jsonEscape(layers[i].second) << "\"}";
    }
    out << "]}";
    return out.str();
}

std::string handleExportRing(const std::string& coinId) {
    HttpResult r = httpRequest("GET", gNodeUrl + "/api/coin/" + urlEncode(coinId));
    if (r.status != 200) return "{\"error\":\"not found\"}";
    std::ostringstream ring;
    ring << "{\"ringVersion\":1,\"coinId\":\"" << jsonEscape(coinId) << "\",\"exportedAt\":"
         << (long long)time(nullptr) * 1000 << ",\"data\":" << r.body << "}";
    return ring.str();
}

std::string handleVerifyRing(const std::string& ringContent) {
    std::string body = ringContent;
    size_t dataPos = body.find("\"data\":");
    if (dataPos == std::string::npos) return "{\"ok\":false,\"error\":\"missing data\"}";
    dataPos += 7;
    std::string inner = body.substr(dataPos);
    if (!inner.empty() && inner.back() == '}') inner.pop_back();
    size_t histPos = inner.find("\"history\":[");
    if (histPos == std::string::npos) return "{\"ok\":false,\"error\":\"missing history\"}";
    std::vector<std::string> records = splitJsonObjects(inner.substr(histPos + 11));
    if (records.empty()) return "{\"ok\":false,\"error\":\"no records\"}";
    std::string prevHash(64, '0');
    long long creationTs = 0;
    std::set<std::string> owners, seenPairs;
    int layers = 0; long long weightBytes = 0; double trust = 1.0;
    for (size_t i = 0; i < records.size(); i++) {
        std::string& obj = records[i];
        std::string type = jsonGetField(obj, "type");
        std::string from = jsonGetField(obj, "from");
        std::string to = jsonGetField(obj, "to");
        std::string hash = jsonGetField(obj, "hash");
        std::string sig = jsonGetField(obj, "signature");
        std::string ph = jsonGetField(obj, "prevHash");
        int sizeBytes = atoi(jsonGetField(obj, "sizeBytes").c_str());
        long long ts = atoll(jsonGetField(obj, "timestamp").c_str());
        if (i == 0) creationTs = ts;
        layers++; weightBytes += sizeBytes;
        if (ph != prevHash && i > 0)
            return "{\"ok\":false,\"error\":\"hash chain broken at layer " + std::to_string(i) + "\"}";
        prevHash = hash;
        std::string payload = buildSignPayload(atoi(jsonGetField(obj, "index").c_str()), ts, type,
            jsonGetField(obj, "coinId"), jsonGetField(obj, "title"), jsonGetField(obj, "encryptedData"),
            jsonGetField(obj, "encryptedCoinKey"), sizeBytes, from, to, ph);
        if (sha256Hex(payload) != hash)
            return "{\"ok\":false,\"error\":\"hash mismatch at layer " + std::to_string(i) + "\"}";
        if (sha256Hex("sigpub:" + from + ":" + payload) != sig)
            return "{\"ok\":false,\"error\":\"signature invalid at layer " + std::to_string(i) + "\"}";
        if (type == "TRANSFER") {
            std::string pairKey = from + ":" + to;
            if (owners.find(to) == owners.end() && seenPairs.find(pairKey) == seenPairs.end()) {
                trust += 0.05; seenPairs.insert(pairKey);
            }
        }
        owners.insert(to);
    }
    long long now = (long long)time(nullptr) * 1000;
    long long ageSeconds = (now - creationTs) / 1000;
    double inactiveDays = ageSeconds / 86400.0;
    if (inactiveDays > 30) trust -= std::min(0.2, (inactiveDays - 30) * 0.001);
    trust = std::max(0.0, std::min(1.0 + records.size() * 0.05, trust));
    std::ostringstream out;
    out << "{\"ok\":true,\"trust\":" << (round(trust * 100) / 100.0)
        << ",\"weightBytes\":" << weightBytes
        << ",\"layers\":" << layers
        << ",\"ageSeconds\":" << ageSeconds
        << ",\"uniqueOwners\":" << owners.size() << "}";
    return out.str();
}