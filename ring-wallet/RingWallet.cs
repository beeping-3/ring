using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public class RingWallet : Form
{
    static readonly HttpClient http = new HttpClient();
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    static string node = "http://localhost:3001";
    static string phrase = null;
    static string address = null;

    TextBox txtNode, txtAddress, txtBalance, txtTo, txtAmount, txtData, txtStatus;
    RichTextBox txtUtxo, txtHistory;
    Button btnNew, btnRefresh, btnExport, btnImport, btnSend, btnSortAsc, btnSortDesc;
    bool sortAsc = false;

    const int LEFT_X = 12;
    const int LEFT_W = 420;
    const int RIGHT_X = 448;
    const int RIGHT_W = 540;

    public RingWallet()
    {
        Text = "RING Wallet";
        ClientSize = new Size(1000, 660);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(27, 27, 29);
        ForeColor = Color.FromArgb(216, 216, 220);
        Font = new Font("Consolas", 9f);

        int y = 12;

        AddLabel("Node URL", LEFT_X, y);
        txtNode = AddText(node, LEFT_X, y + 18, LEFT_W);
        y += 48;

        AddLabel("Address", LEFT_X, y);
        txtAddress = AddText("", LEFT_X, y + 18, LEFT_W, true);
        y += 48;

        AddLabel("Balance", LEFT_X, y);
        txtBalance = AddText("0", LEFT_X, y + 18, 200, true);
        y += 48;

        btnNew = AddButton("New wallet", LEFT_X, y, 110);
        btnRefresh = AddButton("Refresh", LEFT_X + 116, y, 90);
        btnExport = AddButton("Export .ring", LEFT_X + 212, y, 100);
        btnImport = AddButton("Import .ring", LEFT_X + 318, y, 100);
        btnNew.Click += delegate { NewWallet(); };
        btnRefresh.Click += delegate { RefreshAllAsync(); };
        btnExport.Click += delegate { ExportWallet(); };
        btnImport.Click += delegate { ImportWallet(); };
        y += 38;

        AddLabel("Send", LEFT_X, y);
        y += 18;
        txtTo = AddText("", LEFT_X, y, LEFT_W);
        SetPlaceholder(txtTo, "recipient address (64 hex)");
        y += 30;
        txtAmount = AddText("", LEFT_X, y, 140);
        SetPlaceholder(txtAmount, "amount");
        txtData = AddText("", LEFT_X + 148, y, LEFT_W - 148);
        txtData.MaxLength = 32;
        SetPlaceholder(txtData, "data (max 32, a-z A-Z 0-9)");
        y += 30;
        btnSend = AddButton("Send", LEFT_X, y, 120);
        btnSend.Click += delegate { SendAsync(); };
        y += 34;

        txtStatus = AddText("", LEFT_X, y, LEFT_W, true);
        txtStatus.Height = 22;
        y += 30;

        int ry = 12;

        AddLabel("UTXO", RIGHT_X, ry);
        ry += 18;
        txtUtxo = AddRich("", RIGHT_X, ry, RIGHT_W, 160);
        ry += 170;

        btnSortAsc = AddButton("Sort ↑ (old→new)", RIGHT_X, ry, 160);
        btnSortAsc.Click += delegate { sortAsc = true; RenderHistoryAsync(); };
        btnSortDesc = AddButton("Sort ↓ (new→old)", RIGHT_X + 168, ry, 160);
        btnSortDesc.Click += delegate { sortAsc = false; RenderHistoryAsync(); };
        AddLabel("History", RIGHT_X + 340, ry + 4);
        ry += 32;
        txtHistory = AddRich("", RIGHT_X, ry, RIGHT_W, 400);
    }

    void AddLabel(string text, int x, int y)
    {
        var l = new Label();
        l.Text = text; l.Left = x; l.Top = y; l.Width = 200; l.Height = 16;
        l.ForeColor = Color.FromArgb(154, 154, 162);
        Controls.Add(l);
    }

    TextBox AddText(string text, int x, int y, int w, bool readOnly)
    {
        var t = new TextBox();
        t.Text = text; t.Left = x; t.Top = y; t.Width = w; t.Height = 22;
        t.BackColor = Color.FromArgb(36, 36, 39);
        t.ForeColor = Color.FromArgb(230, 230, 234);
        t.BorderStyle = BorderStyle.FixedSingle;
        t.ReadOnly = readOnly;
        Controls.Add(t);
        return t;
    }

    TextBox AddText(string text, int x, int y, int w)
    {
        return AddText(text, x, y, w, false);
    }

    RichTextBox AddRich(string text, int x, int y, int w, int h)
    {
        var t = new RichTextBox();
        t.Text = text; t.Left = x; t.Top = y; t.Width = w; t.Height = h;
        t.BackColor = Color.FromArgb(21, 21, 23);
        t.ForeColor = Color.FromArgb(184, 184, 190);
        t.BorderStyle = BorderStyle.FixedSingle;
        t.ReadOnly = true; t.WordWrap = true;
        Controls.Add(t);
        return t;
    }

    Button AddButton(string text, int x, int y, int w)
    {
        var b = new Button();
        b.Text = text; b.Left = x; b.Top = y; b.Width = w; b.Height = 26;
        b.BackColor = Color.FromArgb(46, 46, 52);
        b.ForeColor = Color.FromArgb(230, 230, 234);
        b.FlatStyle = FlatStyle.Flat;
        b.FlatAppearance.BorderColor = Color.FromArgb(58, 58, 66);
        Controls.Add(b);
        return b;
    }

    void SetPlaceholder(TextBox t, string placeholder)
    {
        t.ForeColor = Color.FromArgb(122, 122, 130);
        t.Text = placeholder;
        t.Enter += delegate
        {
            if (t.Text == placeholder)
            {
                t.Text = "";
                t.ForeColor = Color.FromArgb(230, 230, 234);
            }
        };
        t.Leave += delegate
        {
            if (string.IsNullOrEmpty(t.Text))
            {
                t.Text = placeholder;
                t.ForeColor = Color.FromArgb(122, 122, 130);
            }
        };
    }

    static string Sha256Hex(string s)
    {
        using (var sha = SHA256.Create())
        {
            var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(s));
            var sb = new StringBuilder();
            foreach (var b in bytes) sb.Append(b.ToString("x2"));
            return sb.ToString();
        }
    }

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

    static string RandomPhrase()
    {
        var buf = new byte[32];
        using (var rng = new RNGCryptoServiceProvider()) rng.GetBytes(buf);
        var sb = new StringBuilder();
        foreach (var b in buf) sb.Append(b.ToString("x2"));
        return sb.ToString();
    }

    void SetStatus(string s, Color? c)
    {
        txtStatus.Text = s;
        txtStatus.ForeColor = c.HasValue ? c.Value : Color.FromArgb(154, 154, 162);
    }

    void SetStatus(string s)
    {
        SetStatus(s, null);
    }

    async Task<Dictionary<string, object>> GetJson(string path)
    {
        try
        {
            var s = await http.GetStringAsync(node + path);
            return json.Deserialize<Dictionary<string, object>>(s);
        }
        catch { return null; }
    }

    async Task<Dictionary<string, object>> PostJson(string path, object body)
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

    void NewWallet()
    {
        phrase = RandomPhrase();
        address = Sha256Hex(phrase);
        txtAddress.Text = address;
        MessageBox.Show("SECRET PHRASE (save it):\n\n" + phrase + "\n\nAddress:\n" + address, "New wallet");
        SetStatus("New wallet created", Color.FromArgb(107, 196, 138));
        RefreshAllAsync();
    }

    async void RefreshAllAsync()
    {
        try { await RefreshAll(); } catch { }
    }

    void ExportWallet()
    {
        if (phrase == null || address == null) { SetStatus("No wallet", Color.FromArgb(224, 107, 107)); return; }
        var obj = new Dictionary<string, object>();
        obj["type"] = "ring-wallet";
        obj["version"] = 1;
        obj["address"] = address;
        obj["phrase"] = phrase;
        var s = json.Serialize(obj);
        var dlg = new SaveFileDialog();
        dlg.FileName = address.Substring(0, 12) + ".ring";
        dlg.Filter = "RING wallet|*.ring|All|*.*";
        if (dlg.ShowDialog() == DialogResult.OK) File.WriteAllText(dlg.FileName, s);
    }

    void ImportWallet()
    {
        var dlg = new OpenFileDialog();
        dlg.Filter = "RING wallet|*.ring|All|*.*";
        if (dlg.ShowDialog() != DialogResult.OK) return;
        try
        {
            var s = File.ReadAllText(dlg.FileName);
            var d = json.Deserialize<Dictionary<string, object>>(s);
            var ph = d["phrase"].ToString();
            var ad = d["address"].ToString();
            if (Sha256Hex(ph) != ad) { SetStatus("Address mismatch", Color.FromArgb(224, 107, 107)); return; }
            phrase = ph; address = ad;
            txtAddress.Text = address;
            SetStatus("Imported", Color.FromArgb(107, 196, 138));
            RefreshAllAsync();
        }
        catch (Exception ex) { SetStatus("Error: " + ex.Message, Color.FromArgb(224, 107, 107)); }
    }

    async Task RefreshAll()
    {
        if (!string.IsNullOrEmpty(txtNode.Text)) node = txtNode.Text.TrimEnd('/');
        if (address == null) { SetStatus("No wallet"); return; }
        var b = await GetJson("/balance?address=" + Uri.EscapeDataString(address));
        if (b != null && b.ContainsKey("balance")) txtBalance.Text = b["balance"].ToString();
        var u = await GetJson("/utxo?address=" + Uri.EscapeDataString(address));
        RenderUtxo(u);
        await RenderHistory();
    }

    void RenderUtxo(Dictionary<string, object> u)
    {
        txtUtxo.Clear();
        if (u == null || !u.ContainsKey("utxo")) return;
        var list = (object[])u["utxo"];
        if (list.Length == 0) { txtUtxo.Text = "no utxo"; return; }
        var rows = new List<string>();
        foreach (Dictionary<string, object> x in list)
            rows.Add(x["key"] + " -> " + x["amount"]);
        txtUtxo.Text = string.Join("\n", rows.ToArray());
    }

    async Task RenderHistory()
    {
        txtHistory.Clear();
        if (address == null) return;
        var c = await GetJson("/chain");
        if (c == null || !c.ContainsKey("chain")) return;
        var chain = (object[])c["chain"];
        var rows = new List<HistRow>();
        foreach (Dictionary<string, object> b in chain)
        {
            var blockIdx = Convert.ToInt32(b["index"]);
            var txs = (object[])b["txs"];
            foreach (Dictionary<string, object> tx in txs)
            {
                if (tx["type"].ToString() != "transfer") continue;
                var to = tx["to"] == null ? null : tx["to"].ToString();
                var outputs = (object[])tx["outputs"];
                bool involves = to == address;
                if (!involves)
                {
                    foreach (Dictionary<string, object> o in outputs)
                    {
                        if (o["address"].ToString() == address) { involves = true; break; }
                    }
                }
                if (!involves) continue;
                string line;
                if (to == address)
                {
                    decimal amt = 0;
                    foreach (Dictionary<string, object> o in outputs)
                    {
                        if (o["address"].ToString() == address) amt = Convert.ToDecimal(o["amount"]);
                    }
                    line = "block " + blockIdx + " | in: +" + amt;
                }
                else
                {
                    decimal amt = 0;
                    foreach (Dictionary<string, object> o in outputs)
                    {
                        if (o["address"].ToString() != address) { amt = Convert.ToDecimal(o["amount"]); break; }
                    }
                    line = "block " + blockIdx + " | out: -" + amt;
                }
                var hr = new HistRow();
                hr.Block = blockIdx;
                hr.Line = line;
                hr.TxId = tx["id"].ToString();
                hr.Data = tx.ContainsKey("data") && tx["data"] != null ? tx["data"].ToString() : null;
                rows.Add(hr);
            }
        }
        rows.Sort(delegate (HistRow a, HistRow b) { return sortAsc ? a.Block.CompareTo(b.Block) : b.Block.CompareTo(a.Block); });
        var lines = new List<string>();
        var seen = new HashSet<string>();
        foreach (var r in rows)
        {
            if (seen.Contains(r.TxId)) continue;
            seen.Add(r.TxId);
            lines.Add(r.Line);
            if (r.Data != null)
            {
                var rr = await PostJson("/data", new Dictionary<string, object> { { "txId", r.TxId }, { "address", address } });
                if (rr != null && rr.ContainsKey("ok") && (bool)rr["ok"] && rr.ContainsKey("data"))
                    lines.Add("    data: " + rr["data"]);
            }
        }
        txtHistory.Text = lines.Count == 0 ? "no transfers" : string.Join("\n", lines.ToArray());
    }

    void RenderHistoryAsync()
    {
        RenderHistoryAsyncImpl();
    }

    async void RenderHistoryAsyncImpl()
    {
        try { await RenderHistory(); } catch { }
    }

    async void SendAsync()
    {
        try { await Send(); } catch { }
    }

    string ReadField(TextBox t, string placeholder)
    {
        var v = t.Text.Trim();
        if (v == placeholder) return "";
        return v;
    }

    async Task Send()
    {
        if (phrase == null || address == null) { SetStatus("No wallet", Color.FromArgb(224, 107, 107)); return; }
        var to = ReadField(txtTo, "recipient address (64 hex)");
        if (to.Length != 64) { SetStatus("Bad recipient", Color.FromArgb(224, 107, 107)); return; }
        decimal amount;
        var amountStr = ReadField(txtAmount, "amount");
        if (!decimal.TryParse(amountStr, out amount) || amount <= 0) { SetStatus("Bad amount", Color.FromArgb(224, 107, 107)); return; }
        var data = ReadField(txtData, "data (max 32, a-z A-Z 0-9)");
        if (!string.IsNullOrEmpty(data) && (data.Length > 32 || !System.Text.RegularExpressions.Regex.IsMatch(data, "^[a-zA-Z0-9]+$")))
        { SetStatus("Bad data", Color.FromArgb(224, 107, 107)); return; }

        var u = await GetJson("/utxo?address=" + Uri.EscapeDataString(address));
        if (u == null || !u.ContainsKey("utxo")) { SetStatus("No UTXO", Color.FromArgb(224, 107, 107)); return; }
        var list = (object[])u["utxo"];
        if (list.Length == 0) { SetStatus("No UTXO", Color.FromArgb(224, 107, 107)); return; }

        var draft = new Dictionary<string, object>();
        draft["type"] = "transfer";
        draft["inputs"] = new List<object>();
        var outList = new List<object>();
        var out0 = new Dictionary<string, object>();
        out0["address"] = to; out0["amount"] = amount;
        outList.Add(out0);
        draft["outputs"] = outList;
        if (!string.IsNullOrEmpty(data)) draft["data"] = data;
        var draftSize = json.Serialize(draft).Length;
        var fee = Math.Max(0.0001m, Math.Round(0.0001m * draftSize, 8));
        var total = amount + fee;

        var inputs = new List<object>();
        var outputs = new List<object>();
        var o0 = new Dictionary<string, object>();
        o0["address"] = to; o0["amount"] = amount;
        outputs.Add(o0);
        decimal sum = 0;
        foreach (Dictionary<string, object> x in list)
        {
            var key = x["key"].ToString();
            var parts = key.Split(':');
            var inp = new Dictionary<string, object>();
            inp["tx"] = parts[0];
            inp["index"] = int.Parse(parts[1]);
            inp["phrase"] = phrase;
            inputs.Add(inp);
            sum += Convert.ToDecimal(x["amount"]);
            if (sum >= total) break;
        }
        if (sum < total) { SetStatus("Insufficient funds, need " + total, Color.FromArgb(224, 107, 107)); return; }

        var change = Math.Round(sum - amount - fee, 8);
        string changePhrase = null, changeAddress = null;
        if (change > 0)
        {
            changePhrase = RandomPhrase();
            changeAddress = Sha256Hex(changePhrase);
            var oc = new Dictionary<string, object>();
            oc["address"] = changeAddress; oc["amount"] = change;
            outputs.Add(oc);
        }

        var inputsJson = json.Serialize(inputs);
        var outputsJson = json.Serialize(outputs);
        var idStr = "transfer" + "|" + "" + "|" + "" + "|" + "0" + "|" + "" + "|" + inputsJson + "|" + outputsJson + "|" + (data == null ? "" : data);
        var tx = new Dictionary<string, object>();
        tx["type"] = "transfer";
        tx["inputs"] = inputs;
        tx["outputs"] = outputs;
        tx["id"] = Sha256Hex(idStr);
        if (!string.IsNullOrEmpty(data)) tx["data"] = data;

        var wrap = new Dictionary<string, object> { { "tx", tx } };
        var r = await PostJson("/tx", wrap);
        if (r == null) { SetStatus("Node unreachable", Color.FromArgb(224, 107, 107)); return; }
        if (!r.ContainsKey("ok") || !(bool)r["ok"])
        {
            var err = r.ContainsKey("error") ? r["error"].ToString() : "rejected";
            SetStatus("Rejected: " + err, Color.FromArgb(224, 107, 107));
            return;
        }
        SetStatus("Sent, fee " + r["fee"] + ", size " + r["size"], Color.FromArgb(107, 196, 138));
        if (changePhrase != null)
        {
            MessageBox.Show("CHANGE PHRASE (save it):\n\n" + changePhrase + "\n\nAddress:\n" + changeAddress, "Change");
            phrase = changePhrase;
            address = changeAddress;
            txtAddress.Text = address;
        }
        txtAmount.Text = "amount";
        txtAmount.ForeColor = Color.FromArgb(122, 122, 130);
        txtData.Text = "data (max 32, a-z A-Z 0-9)";
        txtData.ForeColor = Color.FromArgb(122, 122, 130);
        await RefreshAll();
    }

    [STAThread]
    static void Main(string[] args)
    {
        if (args.Length > 0) node = args[0].TrimEnd('/');
        Application.EnableVisualStyles();
        Application.Run(new RingWallet());
    }

    class HistRow
    {
        public int Block;
        public string Line;
        public string TxId;
        public string Data;
    }
}