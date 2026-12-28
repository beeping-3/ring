#include <iostream>
#include <string>
#include "crypto.h"
#include "wallet.h"
#include "ui_server.h"

int main(int argc, char** argv) {
    std::string mode = "";
    std::string importKey = "";
    for (int i = 1; i < argc; i++) {
        std::string a = argv[i];
        if (a == "--generate") mode = "generate";
        else if (a == "--import" && i + 1 < argc) { mode = "import"; importKey = argv[++i]; }
        else if (a == "--node" && i + 1 < argc) gNodeUrl = argv[++i];
        else if (a == "--ui-port" && i + 1 < argc) gUiPort = atoi(argv[++i]);
        else if (a == "--no-browser") gNoBrowser = true;
    }
    logLine("[BOOT]", "RINGC client starting");
    if (mode == "generate") {
        KeyPair kp = generateKeyPair();
        Wallet w;
        w.privHex = kp.privHex; w.pubHex = kp.pubHex; w.address = kp.address; w.loaded = true;
        saveWallet(w);
        logLine("[WALLET]", "Generated new wallet");
        logLine("[WALLET]", "Address: " + w.address);
        logLine("[WALLET]", "Public key: " + w.pubHex);
        logLine("[WALLET]", "Private key saved in wallet.json");
        return 0;
    }
    if (mode == "import") {
        Wallet w;
        w.privHex = importKey;
        w.pubHex = derivePublicFromPrivate(w.privHex);
        w.address = deriveAddressFromPublic(w.pubHex);
        w.loaded = true;
        saveWallet(w);
        logLine("[WALLET]", "Imported private key");
        logLine("[WALLET]", "Address: " + w.address);
        logLine("[WALLET]", "Public key: " + w.pubHex);
        return 0;
    }
    if (!loadWallet(gWallet)) {
        logLine("[WALLET]", "No wallet.json found. Run with --generate first.");
        return 1;
    }
    logLine("[WALLET]", "Loaded wallet: " + gWallet.address);
    logLine("[SERVER]", "Node URL: " + gNodeUrl);
    logLine("[CRYPTO]", "SHA-256 and key-wrapping engine ready");
    logLine("[RING-FILE]", "Export/verify handlers ready");
    uiServerLoop();
    return 0;
}