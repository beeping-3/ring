#pragma once
#include <string>

struct WalletState {
    std::string addr;
    std::string pubkey;
    std::string privkey;
    int nonce = 0;
    long long balance_units = 0;
    long long staked_units = 0;
    std::string network_pool;
    std::string total_supply;
};

void walletCreate(WalletState& w);
bool walletImport(WalletState& w, const std::string& privkeyHex);
void walletRefresh(WalletState& w, const std::string& baseUrl);
void walletGetStats(WalletState& w, const std::string& baseUrl);
bool walletSend(WalletState& w, const std::string& baseUrl,
                const std::string& type,
                const std::string& to,
                long long amountUnits,
                const std::string& data,
                std::string& outMsg);

std::string unitsToCoin(long long units);
long long parseCoinsToUnits(const std::string& s);