import { refundEvent } from './oturum.mjs';
// FLOP TESTNET: süresi dolmuş, takılı kalan ödeme kanalından emanet FLOP'u iade alır.
// Zincirdeki computeChannel.timeout(kanal) çağrısını yapar ("Open" kanal, süre dolduktan sonra tam iade).
// Kullanım: node kanal-iade.mjs <kanal-id>
// Güvenlik: önce zincirden kanalı okur; sahibi bu cüzdan değilse, durum "Open" değilse ya da
// süre dolmadıysa HİÇBİR ŞEY İMZALAMAZ. Şifreyi ekranda göstermez, hiçbir yere göndermez.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const RPC = 'wss://testnet.flop.network';
// Cüzdan klasörü: FLOP_WALLET_DIR ortam değişkeni, yoksa ev klasöründe .flop-testnet-agent (repo DIŞINDA).
const DIR = process.env.FLOP_WALLET_DIR || join(homedir(), '.flop-testnet-agent');
const WALLET = join(DIR, 'cuzdan-sifreli.json');

const kanalId = process.argv[2];
if (!/^0x[0-9a-fA-F]{64}$/.test(kanalId ?? '')) {
  console.log('Kullanım: node kanal-iade.mjs 0x<64 haneli kanal numarası>');
  process.exit(1);
}
if (!existsSync(WALLET)) throw new Error('Cüzdan dosyası yok: ' + WALLET);

function askHidden(question) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) throw new Error('Bu komutu kendi terminalinde çalıştır.');
    process.stdout.write(question);
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          process.stdin.off('data', onData);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') process.exit(1);
        if (ch === '\u0008' || ch === '\u007f') value = value.slice(0, -1);
        else value += ch;
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
    process.stdin.on('data', onData);
  });
}

function askLine(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (a) => { rl.close(); resolve(a.trim()); });
  });
}

const { ApiPromise, WsProvider } = await import('@polkadot/api');
const { Keyring } = await import('@polkadot/keyring');
const { cryptoWaitReady } = await import('@polkadot/util-crypto');
await cryptoWaitReady();

const keystore = JSON.parse(readFileSync(WALLET, 'utf8'));
const api = await ApiPromise.create({ provider: new WsProvider(RPC, 5000, {}, 90000) });
let cikis = 0;
try {
  if (!api.tx.computeChannel?.timeout) throw new Error('DUR: zincirde computeChannel.timeout çağrısı yok.');

  // 1) Salt okunur doğrulama
  const ozet = (await api.query.computeChannel.channels(kanalId)).toHuman();
  if (!ozet) throw new Error('DUR: kanal zincirde bulunamadı (zaten kapanmış olabilir).');
  const baslik = await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead());
  const blok = BigInt(baslik.number.toString());
  const sayi = (s) => BigInt(String(s).replaceAll(',', ''));
  const bitis = sayi(ozet.openedAt) + sayi(ozet.sla.maxDuration);
  console.log('Kanal durumu :', ozet.state);
  console.log('Emanet       :', ozet.escrow, '(en küçük birim; 18 sıfır = FLOP)');
  console.log('Süre bitişi  : blok', bitis.toString(), '| kesinleşmiş blok:', blok.toString());
  if (ozet.agent !== keystore.address) throw new Error('DUR: kanalın sahibi bu cüzdan değil.');
  if (ozet.state !== 'Open') throw new Error(`DUR: kanal "${ozet.state}" durumunda; bu komut yalnız "Open" kanal içindir.`);
  if (blok <= bitis) throw new Error('DUR: kanalın süresi henüz dolmadı, iade istenemez.');

  // 2) İşlemi hazırla, ücreti göster, onay iste
  const pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).createFromJson(keystore);
  pair.decodePkcs8(await askHidden('Cüzdan şifresi: '));
  const tx = api.tx.computeChannel.timeout(kanalId);
  const info = await tx.paymentInfo(pair);
  console.log('Tahmini işlem ücreti:', info.partialFee.toHuman());
  if ((await askLine('İade işlemini göndermek için EVET yaz: ')) !== 'EVET') {
    console.log('İptal edildi. Hiçbir şey gönderilmedi.');
  } else {
    console.log('Gönderiliyor, kesinleşene kadar bekleniyor (birkaç dakika sürebilir)...');
    await new Promise((resolve, reject) => {
      const sure = setTimeout(() => reject(new Error('Zaman aşımı: sonucu explorer ya da bakiyeyle kontrol et, TEKRAR GÖNDERME.')), 10 * 60 * 1000);
      tx.signAndSend(pair, (r) => {
        if (!r.status.isFinalized) return;
        if (r.dispatchError) {
          clearTimeout(sure);
          const d = r.dispatchError;
          const m = d.isModule ? (({ section, name }) => `${section}.${name}`)(api.registry.findMetaError(d.asModule)) : d.toString();
          reject(new Error('İşlem reddedildi: ' + m));
        } else {
          if (!refundEvent(r.events, kanalId, 'timeout')) {
            clearTimeout(sure);
            return reject(new Error('İade olayı doğrulanamadı. Tekrar göndermeden önce kontrol edin.'));
          }
          clearTimeout(sure);
          console.log('Blokta:', r.status.asFinalized.toHex());
          for (const { event } of r.events) console.log(' olay:', `${event.section}.${event.method}`);
          resolve();
        }
      }).catch((e) => { clearTimeout(sure); reject(e); });
    });
    console.log('Bitti. Bakiyeyi ve kanalı birkaç dakika sonra kontrol et.');
  }
} catch (e) {
  console.error(e.message);
  cikis = 1;
} finally {
  await api.disconnect();
}
process.exit(cikis);
