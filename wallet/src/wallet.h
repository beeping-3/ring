#pragma once
#include <string>

struct WalletState {
    std::string addr;
    std::string pubkey;
    std::string privkey;
    int nonce = 0;
    double balance = 0;
    double staked = 0;
};

void walletCreate(WalletState& w);
bool walletImport(WalletState& w, const std::string& privkeyHex);
void walletRefresh(WalletState& w, const std::string& baseUrl);
bool walletSend(WalletState& w, const std::string& baseUrl,
                const std::string& type,
                const std::string& to,
                double amount,
                const std::string& data,
                std::string& outMsg);