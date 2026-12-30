#pragma once
#include <cstdint>
#include <string>
#include <vector>

struct WalletState {
    std::string addr;
    std::string pubkey;
    std::string privkey;
    uint64_t nonce = 0;
    uint64_t balanceSat = 0;
    uint64_t stakedSat = 0;
    uint64_t effectiveBalanceSat = 0;
    uint64_t effectiveStakedSat = 0;
};

struct IncomingTx {
    std::string from;
    std::string data;
    uint64_t amountSat = 0;
};

bool parseAmountToSat(const std::string& input, uint64_t& outSat);
std::string formatSat(uint64_t sat);
void walletCreate(WalletState& w);
bool walletImport(WalletState& w, const std::string& privkeyHex);
bool walletRefresh(WalletState& w, const std::string& baseUrl, std::string& outErr);
bool walletFetchIncoming(WalletState& w, const std::string& baseUrl, std::vector<IncomingTx>& out);
bool walletSend(const WalletState& snapshot,
                const std::string& baseUrl,
                const std::string& type,
                const std::string& to,
                uint64_t amountSat,
                const std::string& data,
                std::string& outMsg,
                uint64_t& outAmountSat);