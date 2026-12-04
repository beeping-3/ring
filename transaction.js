const { sha256 } = require('./crypto');

class Transaction {
  constructor(inputs, outputs, timestamp = Date.now()) {
    this.inputs = inputs;
    this.outputs = outputs;
    this.timestamp = timestamp;
    this.nonce = 0;
    this.hash = this.calculateHash();
  }

  calculateHash() {
    return sha256(JSON.stringify({
      inputs: this.inputs.map(i => ({ txHash: i.txHash, index: i.index, amount: i.amount })),
      outputs: this.outputs,
      timestamp: this.timestamp,
      nonce: this.nonce
    }));
  }

  mine() {
    const target = '000';
    while (!this.hash.startsWith(target)) {
      this.nonce++;
      this.hash = this.calculateHash();
    }
    return this;
  }

  isValid() {
    if (!this.inputs.length || !this.outputs.length) return false;
    if (!this.hash.startsWith('000')) return false;
    if (this.hash !== this.calculateHash()) return false;
    let totalIn = 0;
    let totalOut = 0;
    for (const input of this.inputs) totalIn += input.amount;
    for (const out of this.outputs) {
      if (out.amount <= 0) return false;
      totalOut += out.amount;
    }
    return totalIn >= totalOut;
  }
}

module.exports = Transaction;