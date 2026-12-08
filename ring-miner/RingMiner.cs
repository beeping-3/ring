using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

class RingMiner
{
    const int MEMORY_SIZE = 16 * 1024 * 1024;
    const int JUMPS = 1000;
    const int TIP_CHECK_EVERY = 5000;

    static readonly HttpClient http = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
    static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
    static string node = "http://localhost:3001";
    static string address = "";

    static string Sha256Hex(byte[] data)
    {
        using (var sha = SHA256.Create())
        {
            var bytes = sha.ComputeHash(data);
            var sb = new StringBuilder();
            foreach (var b in bytes) sb.Append(b.ToString("x2"));
            return sb.ToString();
        }
    }

    static string Sha256Hex(string s)
    {
        return Sha256Hex(Encoding.UTF8.GetBytes(s));
    }

    static byte[] HexToBytes(string hex)
    {
        var bytes = new byte[hex.Length / 2];
        for (int i = 0; i < bytes.Length; i++)
            bytes[i] = Convert.ToByte(hex.Substring(i * 2, 2), 16);
        return bytes;
    }

    static uint ReadU32Be(byte[] buf, int off)
    {
        return ((uint)buf[off] << 24) | ((uint)buf[off + 1] << 16) | ((uint)buf[off + 2] << 8) | buf[off + 3];
    }

    static async Task<Dictionary<string, object>> GetJson(string path)
    {
        try
        {
            var s = await http.GetStringAsync(node + path);
            return json.Deserialize<Dictionary<string, object>>(s);
        }
        catch { return null; }
    }

    static async Task<Dictionary<string, object>> PostJson(string path, object body)
    {
        try
        {
            var jsonStr = json.Serialize(body);
            var content = new StringContent(jsonStr, Encoding.UTF8, "application/json");
            var resp = await http.PostAsync(node + path, content);
            var s = await resp.Content.ReadAsStringAsync();
            return json.Deserialize<Dictionary<string, object>>(s);
        }
        catch { return null; }
    }

    static byte[] BuildMemory(byte[] seed)
    {
        var mem = new byte[MEMORY_SIZE];
        var bytes = HexToBytes(Sha256Hex(seed));
        for (int i = 0; i < MEMORY_SIZE; i += 32)
        {
            Array.Copy(bytes, 0, mem, i, 32);
            bytes = HexToBytes(Sha256Hex(bytes));
        }
        return mem;
    }

    static string FmtDec(decimal d)
    {
        var s = d.ToString(System.Globalization.CultureInfo.InvariantCulture);
        if (s.Contains("."))
        {
            s = s.TrimEnd('0').TrimEnd('.');
            if (s == "" || s == "-") s = "0";
        }
        return s;
    }

    static string FmtNum(object v)
    {
        if (v == null) return "";
        if (v is decimal) return FmtDec((decimal)v);
        if (v is int || v is long) return Convert.ToInt64(v).ToString(System.Globalization.CultureInfo.InvariantCulture);
        if (v is double) return FmtDec((decimal)(double)v);
        return v.ToString();
    }

    static bool IsNum(object v)
    {
        return v is decimal || v is int || v is long || v is double;
    }

    static string CanonTx(Dictionary<string, object> tx)
    {
        var inputsStr = "";
        if (tx.ContainsKey("inputs") && tx["inputs"] is ArrayList)
        {
            var parts = new List<string>();
            foreach (Dictionary<string, object> i in (ArrayList)tx["inputs"])
            {
                var itx = i.ContainsKey("tx") && i["tx"] != null ? i["tx"].ToString() : "";
                var idx = i.ContainsKey("index") ? FmtNum(i["index"]) : "";
                parts.Add(itx + ":" + idx);
            }
            inputsStr = string.Join(",", parts.ToArray());
        }
        var outputsStr = "";
        if (tx.ContainsKey("outputs") && tx["outputs"] is ArrayList)
        {
            var parts = new List<string>();
            foreach (Dictionary<string, object> o in (ArrayList)tx["outputs"])
            {
                var oa = o.ContainsKey("address") && o["address"] != null ? o["address"].ToString() : "";
                parts.Add(oa + ":" + FmtNum(o.ContainsKey("amount") ? o["amount"] : null));
            }
            outputsStr = string.Join(",", parts.ToArray());
        }
        var from = tx.ContainsKey("from") && tx["from"] != null ? tx["from"].ToString() : "";
        var to = tx.ContainsKey("to") && tx["to"] != null ? tx["to"].ToString() : "";
        var nonce = tx.ContainsKey("nonce") && tx["nonce"] != null ? FmtNum(tx["nonce"]) : "";
        var amount = "";
        object am;
        if (tx.TryGetValue("amount", out am) && IsNum(am)) amount = FmtNum(am);
        var data = tx.ContainsKey("data") && tx["data"] != null ? tx["data"].ToString() : "";
        return tx["type"].ToString() + "|" + from + "|" + to + "|" + amount + "|" + nonce + "|" + inputsStr + "|" + outputsStr + "|" + data;
    }

    static string BuildTxId(Dictionary<string, object> tx)
    {
        return Sha256Hex(CanonTx(tx));
    }

    static async Task MineOnce()
    {
        var tip = await GetJson("/tip");
        if (tip == null) { Console.WriteLine("Node unreachable"); return; }

        var mp = await GetJson("/mempool");
        var utxoResp = await GetJson("/utxo");

        var mempool = new List<Dictionary<string, object>>();
        if (mp != null && mp.ContainsKey("mempool"))
            mempool = ((ArrayList)mp["mempool"]).Cast<Dictionary<string, object>>().ToList();

        var utxoMap = new Dictionary<string, decimal>();
        if (utxoResp != null && utxoResp.ContainsKey("utxo"))
            foreach (Dictionary<string, object> u in (ArrayList)utxoResp["utxo"])
                utxoMap[u["key"].ToString()] = Convert.ToDecimal(u["amount"]);

        var txs = new List<Dictionary<string, object>>();
        decimal fees = 0;
        var spent = new HashSet<string>();

        foreach (var rawTx in mempool)
        {
            if (!rawTx.ContainsKey("type") || rawTx["type"].ToString() != "transfer") continue;
            if (!(rawTx["inputs"] is ArrayList) || !(rawTx["outputs"] is ArrayList)) continue;
            var inputs = ((ArrayList)rawTx["inputs"]).Cast<Dictionary<string, object>>().ToList();
            var outputs = ((ArrayList)rawTx["outputs"]).Cast<Dictionary<string, object>>().ToList();

            bool ok = true;
            decimal inSum = 0, outSum = 0;

            foreach (var inp in inputs)
            {
                var key = inp["tx"].ToString() + ":" + inp["index"].ToString();
                if (spent.Contains(key) || !utxoMap.ContainsKey(key)) { ok = false; break; }
                inSum += utxoMap[key];
            }
            if (!ok) continue;
            foreach (var o in outputs) outSum += Convert.ToDecimal(o["amount"]);

            foreach (var inp in inputs) spent.Add(inp["tx"].ToString() + ":" + inp["index"].ToString());
            txs.Add(rawTx);
            fees += (inSum - outSum);
        }

        fees = Math.Round(fees, 8);

        long nextIndex = Convert.ToInt64(tip["index"]) + 1;
        var prevHash = tip["hash"].ToString();
        var nextTarget = tip["nextTarget"].ToString();
        decimal reward = Convert.ToDecimal(tip["reward"]);
        long blockTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        var coinbase = new Dictionary<string, object>
        {
            { "type", "coinbase" },
            { "to", address },
            { "amount", Math.Round(reward + fees, 8) },
            { "id", "" }
        };
        coinbase["id"] = BuildTxId(coinbase);

        Console.WriteLine("Building job for block " + nextIndex + " target " + nextTarget.Substring(0, 12) + " reward " + reward + "...");
        Console.WriteLine("Block includes " + txs.Count + " txs, fees " + fees + ", coinbase " + coinbase["amount"]);

        var seedStr = nextIndex + "|" + prevHash + "|" + blockTs + "|" + nextTarget;
        var seed = Sha256Hex(seedStr);
        var seedBytes = HexToBytes(seed);

        var mem = BuildMemory(seedBytes);
        var target = BigInteger.Parse("0" + nextTarget, System.Globalization.NumberStyles.HexNumber);

        var allTxs = new List<object> { coinbase };
        foreach (var t in txs) allTxs.Add(t);
        var txsJson = json.Serialize(allTxs);

        long nonce = 0;
        long attempts = 0;
        var start = DateTime.UtcNow;

        while (true)
        {
            attempts++;
            var baseBytes = HexToBytes(Sha256Hex(nonce.ToString()));
            uint idx = ReadU32Be(baseBytes, 0) % MEMORY_SIZE;
            for (int j = 0; j < JUMPS; j++)
            {
                int off = (int)(idx % (MEMORY_SIZE - 4)) & ~3;
                uint v = ReadU32Be(mem, off);
                idx = (idx + v) % MEMORY_SIZE;
            }
            int off2 = (int)(idx % (MEMORY_SIZE - 4)) & ~3;
            uint val = ReadU32Be(mem, off2);
            var mh = Sha256Hex(idx.ToString() + "|" + val.ToString());
            var header = nextIndex + "|" + prevHash + "|" + blockTs + "|" + nextTarget + "|" + nonce + "|" + mh + "|" + txsJson + "|" + FmtDec(fees);
            var blockHash = Sha256Hex(header);

            if (BigInteger.Parse("0" + blockHash, System.Globalization.NumberStyles.HexNumber) <= target)
            {
                var elapsed = (DateTime.UtcNow - start).TotalSeconds;
                Console.WriteLine("Found nonce " + nonce + " in " + attempts + " attempts, hash " + blockHash.Substring(0, 12) + "...");

                var blockTxs = new List<object> { coinbase };
                foreach (var t in txs) blockTxs.Add(t);

                var block = new Dictionary<string, object>();
                block["index"] = nextIndex;
                block["prev"] = prevHash;
                block["ts"] = blockTs;
                block["target"] = nextTarget;
                block["nonce"] = nonce;
                block["memoryHash"] = mh;
                block["fees"] = fees;
                block["txs"] = blockTxs;
                block["hash"] = "";

                var finalTxsJson = json.Serialize(blockTxs);
                var hashStr = nextIndex + "|" + prevHash + "|" + blockTs + "|" + nextTarget + "|" + nonce + "|" + mh + "|" + finalTxsJson + "|" + FmtDec(fees);
                block["hash"] = Sha256Hex(hashStr);

                var wrap = new Dictionary<string, object> { { "block", block } };
                var r = await PostJson("/block", wrap);
                if (r != null && r.ContainsKey("ok") && (bool)r["ok"])
                    Console.WriteLine("Block " + nextIndex + " accepted, reward " + coinbase["amount"] + " (fees " + fees + ")");
                else
                    Console.WriteLine("Block rejected: " + (r != null && r.ContainsKey("error") ? r["error"].ToString() : "no response"));
                return;
            }

            if (attempts % TIP_CHECK_EVERY == 0)
            {
                var tipNow = await GetJson("/tip");
                if (tipNow == null || tipNow["hash"].ToString() != prevHash)
                {
                    Console.WriteLine("Tip changed while mining block " + nextIndex + ", restarting on new tip");
                    return;
                }
            }

            nonce++;
            if (attempts % 500 == 0)
            {
                var elapsed = (DateTime.UtcNow - start).TotalSeconds;
                var rate = attempts / Math.Max(0.001, elapsed);
                try { Console.Title = "RING Miner | height " + (nextIndex - 1) + " | " + rate.ToString("F0") + "/s | target " + nextTarget.Substring(0, 8) + " | reward " + reward; } catch { }
            }
        }
    }

    static void Main(string[] args)
    {
        Console.WriteLine("RING Miner");
        if (args.Length >= 2)
        {
            node = args[0].TrimEnd('/');
            address = args[1].Trim();
        }
        else
        {
            Console.Write("Node URL [" + node + "]: ");
            var n = Console.ReadLine();
            if (!string.IsNullOrWhiteSpace(n)) node = n.Trim().TrimEnd('/');
            Console.Write("Address (64 hex): ");
            address = Console.ReadLine().Trim();
        }
        if (address.Length != 64) { Console.WriteLine("Bad address"); return; }
        Console.WriteLine("Miner for " + address);
        Console.WriteLine("Node: " + node);
        RunAsync().GetAwaiter().GetResult();
    }

    static async Task RunAsync()
    {
        while (true)
        {
            await MineOnce();
            await Task.Delay(1000);
        }
    }
}
