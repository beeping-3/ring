#pragma once
#include <string>
#include <vector>
#include <utility>

struct CoinLayer {
    int index;
    std::string type;
    std::string timestamp;
    std::string title;
    std::string encryptedData;
    std::string encryptedCoinKey;
    std::string from;
    std::string to;
};

std::vector<CoinLayer> fetchCoinHistory(const std::string& coinId);
int getNextIndex();
std::string getLastHashFromChain();
std::string buildSignPayload(int index, long long timestamp, const std::string& type,
    const std::string& coinId, const std::string& title, const std::string& encData,
    const std::string& encKey, int sizeBytes, const std::string& from,
    const std::string& to, const std::string& prevHash);
bool sendTransaction(int index, long long timestamp, const std::string& type,
    const std::string& coinId, const std::string& title, const std::string& encData,
    const std::string& encKey, int sizeBytes, const std::string& from,
    const std::string& to, const std::string& prevHash);
bool mintCoin(const std::string& title, const std::string& secretContent,
    std::string& outCoinId, std::string& outError);
bool transferCoin(const std::string& coinId, const std::string& recipientAddr,
    const std::string& newSecret, const std::string& newTitle, std::string& outError);
bool decryptCoinLayers(const std::string& coinId,
    std::vector<std::pair<std::string,std::string>>& outLayers, std::string& outError);
std::string buildNetworkJson();
std::string buildMyCoinsJson();
std::string buildCoinDetailJson(const std::string& coinId);
std::string buildOpenJson(const std::string& coinId);
std::string handleExportRing(const std::string& coinId);
std::string handleVerifyRing(const std::string& ringContent);