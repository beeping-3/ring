using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

class RingMiner
{
    const int MEMORY_SIZE = 16 * 1024 * 1024;
    const int JUMPS = 1000;

    static readonly HttpClient http = new HttpClient();
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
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

    static async Task MineOnce()
    {
        var tip = await GetJson("/tip");
        if (tip == null) { Console.WriteLine("Node unreachable"); return; }

        long nextIndex = Convert.ToInt64(tip["index"]) + 1;
        var prevHash = tip["hash"].ToString();
        var nextTarget = tip["nextTarget"].ToString();
        decimal reward = Convert.ToDecimal(tip["reward"]);
        long blockTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        Console.Title = "RING Miner | height " + (nextIndex - 1) + " | target " + nextTarget.Substring(0, 8) + " | reward " + reward;

        var seedStr = nextIndex + "|" + prevHash + "|" + blockTs + "|" + nextTarget;
        var seed = Sha256Hex(seedStr);
        var seedBytes = HexToBytes(seed);
        var seed2 = Sha256Hex(seedBytes);
        var seed2Bytes = HexToBytes(seed2);

        var mem = BuildMemory(seed2Bytes);
        var target = System.Numerics.BigInteger.Parse("0" + nextTarget, System.Globalization.NumberStyles.HexNumber);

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
            var header = nextIndex + "|" + prevHash + "|" + blockTs + "|" + nextTarget + "|" + nonce + "|" + mh;
            var blockHash = Sha256Hex(header);
            if (System.Numerics.BigInteger.Parse("0" + blockHash, System.Globalization.NumberStyles.HexNumber) <= target)
            {
                var elapsed = (DateTime.UtcNow - start).TotalSeconds;
                var rate = attempts / Math.Max(0.001, elapsed);
                Console.WriteLine("Found nonce " + nonce + " in " + attempts + " attempts " + elapsed.ToString("F1") + "s (" + rate.ToString("F0") + "/s), hash " + blockHash.Substring(0, 12) + "...");

                var coinbase = new Dictionary<string, object>();
                coinbase["type"] = "coinbase";
                coinbase["to"] = address;
                coinbase["amount"] = reward;
                coinbase["id"] = "";
                var coinbaseIdStr = "coinbase" + "|" + "" + "|" + address + "|" + reward + "|" + "" + "|" + "[]" + "|" + "[]" + "|" + "";
                coinbase["id"] = Sha256Hex(coinbaseIdStr);

                var txs = new List<object>();
                txs.Add(coinbase);
                var txsJson = json.Serialize(txs);
                var block = new Dictionary<string, object>();
                block["index"] = nextIndex;
                block["prev"] = prevHash;
                block["ts"] = blockTs;
                block["target"] = nextTarget;
                block["nonce"] = nonce;
                block["memoryHash"] = mh;
                block["fees"] = 0;
                block["txs"] = txs;
                block["hash"] = "";
                var hashStr = nextIndex + "|" + prevHash + "|" + blockTs + "|" + nextTarget + "|" + nonce + "|" + mh + "|" + txsJson + "|" + "0";
                block["hash"] = Sha256Hex(hashStr);

                var wrap = new Dictionary<string, object> { { "block", block } };
                var r = await PostJson("/block", wrap);
                if (r != null && r.ContainsKey("ok") && (bool)r["ok"])
                    Console.WriteLine("Block " + nextIndex + " accepted, reward " + reward);
                else
                    Console.WriteLine("Block rejected: " + (r != null && r.ContainsKey("error") ? r["error"].ToString() : "no response"));
                return;
            }
            nonce++;
            if (attempts % 500 == 0)
            {
                var elapsed = (DateTime.UtcNow - start).TotalSeconds;
                var rate = attempts / Math.Max(0.001, elapsed);
                Console.Title = "RING Miner | height " + (nextIndex - 1) + " | " + rate.ToString("F0") + "/s | target " + nextTarget.Substring(0, 8) + " | reward " + reward;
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
        while (true) await MineOnce();
    }
}