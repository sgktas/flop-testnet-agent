// FLOP TESTNET otomatik döngü: ücret uygunsa harcar, sonra faucet'ten yeni test FLOP ister.
// Komutlar:
//   node otomatik.mjs          -> şifreyi BİR KEZ sorar, görünmez bir süreç olarak arka planda çalışır
//   node otomatik.mjs tek      -> ücret düşük olunca TEK 0.6 FLOP denemesi; başarısızsa durur, başarılıysa normal döngü
//   node otomatik.mjs durum    -> çalışıyor mu, son kayıtlar
//   node otomatik.mjs durdur   -> en geç 1 dakikada (süren işlem bittikten sonra) durur
//   node otomatik.mjs deneme   -> salt okunur tek kontrol, şifre istemez, hiçbir şey göndermez
// Şifre diske yazılmaz; yalnız çalışan sürecin belleğinde durur. Bilgisayar kapanınca yeniden başlatılır.

import { candidates, session, refundEvent } from './oturum.mjs';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// --- Ayarlar -------------------------------------------------------------
// Madenci: ortam değişkenleriyle değiştirilebilir. Varsayılan, test edildiği topluluk madencisi (Outcrop m26).
// Hepimiz aynı madenciye yüklenmeyelim: güncel liste https://m1.flop.outcrop.vc/api/miners
// ve https://testnet.flopscan.io (çevrimiçi madenciler).
const MINER = process.env.FLOP_MINER || '5CXs5ahxjhRuYHFi2XLgG7oic9woYFMVNPTzEdcr2nbSYtmD';
const ENDPOINT = process.env.FLOP_ENDPOINT || 'https://m26.flop.outcrop.vc';
const INDEXER = process.env.FLOP_INDEXER_URL || null; // imzalı teklif dizini; boşsa madenci adresi kullanılır
const MODEL = process.env.FLOP_MODEL || 'qwen/qwen3-14b';
const MAX_ACILIS_UCRETI = 0.6;  // FLOP; kanal açma ücreti bunun üstündeyse beklenir (normali ≈0.01; 12 Ara 2026 ücret 0.53 olunca 0.05ten yükseltildi)
const UCRET_KATI = 2.5;        // açılış + kapanış + dalgalanma payı (ücretin katı)
const SABIT_PAY = 0.3;         // FLOP
const MIN_HARCAMA = 0.6;       // FLOP; faucet yenilemesi madenci payı ≥0.425 istiyor (0.6 × %85 = 0.51)
const MAX_HARCAMA = 2.0;       // FLOP; bakiye küçükken tavan (taban değer)
const HARCAMA_ORANI = 0.4;     // 13 Ara 2026: tavan bakiyeyle büyür, bakiyenin en fazla %40'ı (voucher = kesinleşen harcama)
const TAVAN_UST = 10.0;        // FLOP; günlük faucet kadar; tek harcama bunu geçmez
const harcamaTavani = bakiye => Math.max(MAX_HARCAMA, Math.min(TAVAN_UST, Math.floor(bakiye * HARCAMA_ORANI * 10) / 10));
const ELDE_TUT = 3.0;          // FLOP; harcamadan sonra bakiye bunun altına düşecekse harcama yapılmaz
const GUNLUK_HATA_SINIRI = 2;  // 24 saatte bu kadar başarısız harcamadan sonra beklenir
const KONTROL_SN = 60;
// Tek deneme de aynı imzalı teklif kontrolünden geçer.
const TEK_UCRET_SINIRI = 0.05; // FLOP
const TEK_TUTAR = 0.6;         // FLOP
// Başlangıç/kurtarma: bakiye ELDE_TUT altındaysa (ör. ilk talepten gelen 1 FLOP), musluğu açacak
// TEK küçük harcama, yalnız ücret çok düşükken ve sınırlı sayıda denenir.
// Yalnız yeni başlayan cüzdan içindir: ilk normal harcama kesinleşince durum dosyasına
// rutin=true yazılır ve kurtarma kalıcı olarak devreden çıkar (bakiye sonra düşse de denenmez).
const KURTARMA_TUTAR = 0.6;      // FLOP
const KURTARMA_UST_BAKIYE = ELDE_TUT + 1; // FLOP; yalnız bakiye bunun altındayken (normal harcamanın yapamadığı aralık)
const KURTARMA_PAYI = 1.3;       // açılış ücretinin katı (gönderim sırasında artış payı)
const KURTARMA_UCRET_SINIRI = 0.02; // FLOP; açılış ücreti bunun üstündeyse denenmez
const KURTARMA_SINIRI = 3;          // toplam deneme hakkı (otomatik-durum.json'daki kurtarmaSayisi)
const KURTARMA_ARA_DK = 30;         // iki deneme arasında en az bu kadar dakika
const ASGARI_BAKIYE = 0.01;      // FLOP; zincirin hesapta kalmasını istediği tutar

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const RPC = 'wss://testnet.flop.network';
const FAUCET = 'https://faucet.flop.network';
const CLAIM_PATH = '/v1/testnet/agent-claims';
const SAAT = 3600 * 1000;

const BURA = dirname(fileURLToPath(import.meta.url));
// Cüzdan klasörü: FLOP_WALLET_DIR, yoksa ev klasöründe .flop-testnet-agent (repo DIŞINDA).
const CUZDAN_DIR = process.env.FLOP_WALLET_DIR || join(homedir(), '.flop-testnet-agent');
const WALLET = join(CUZDAN_DIR, 'cuzdan-sifreli.json');
const CLAIM = join(CUZDAN_DIR, 'son-talep.json');
const modules = join(BURA, 'node_modules');
const DURUM = join(BURA, 'otomatik-durum.json');
const KAYIT = join(BURA, 'otomatik.log');
const PIDF = join(BURA, 'otomatik.pid');
const DUR = join(BURA, 'otomatik.dur');
// Dışarıdan istekler durum dosyasına değil bu dosyalara yazılır; döngü kendi kaydını yazarken onları silemez.
const IADE_KUYRUK = join(BURA, 'iade-kuyrugu.txt'); // satır başına bir kanal numarası
const SIFIRLA = join(BURA, 'otomatik.sifirla');     // varsa günlük hata sayacı sıfırlanır

const SORULAR = [
  'Bir muhasebe sorumlusu aylık kapanışta hangi kontrolleri yapmalıdır?',
  'Küçük bir işletme nakit akışını haftalık olarak nasıl takip eder?',
  'KDV beyannamesi hazırlanırken en sık yapılan hatalar nelerdir?',
  'Banka mutabakatı adım adım nasıl yapılır, hangi kalemler farklı çıkar?',
  'Alacak tahsilatını hızlandırmak için hangi yöntemler kullanılabilir?',
  'Gider belgelerinin düzenli saklanması için basit bir sistem nasıl kurulur?',
];

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const uyu = (ms) => new Promise((r) => setTimeout(r, ms));
let sonMesaj = '';
function log(mesaj, tekrarsiz = false) {
  if (tekrarsiz && mesaj === sonMesaj) return;
  sonMesaj = mesaj;
  const satir = `${new Date().toLocaleString('tr-TR')} | ${String(mesaj).replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').replace(/\n(?!\s)/g, '\n  ')}`;
  appendFileSync(KAYIT, satir + '\n');
  if (process.stdout.isTTY) console.log(satir);
}

// İlk değerler: henüz talep kaydı yok. "node flop.mjs talep" başarılı olunca sonGrant buraya yazılır.
function durumOku() {
  if (existsSync(DURUM)) return readJson(DURUM);
  return { sonGrant: 0, harcandi: false, hatalar: [], faucetBekle: 0, takiliKanal: null };
}
const durumYaz = (d) => writeFileSync(DURUM, JSON.stringify(d, null, 2));

// --- Zincir --------------------------------------------------------------
async function zincir(is, sureMs = 120000) {
  const { ApiPromise, WsProvider } = await import('@polkadot/api');
  const saglayici = new WsProvider(RPC, 5000, {}, 60000);
  let sayac;
  try {
    return await Promise.race([
      (async () => {
        const api = await ApiPromise.create({ provider: saglayici, noInitWarn: true });
        if (api.genesisHash.toHex() !== GENESIS) throw new Error('DUR: zincir kimliği beklenen testnet değil.');
        return is(api);
      })(),
      sureMs === null ? new Promise(() => {}) : new Promise((_, red) => { sayac = setTimeout(() => red(new Error('zincir yanıt vermedi')), sureMs); }),
    ]);
  } finally {
    clearTimeout(sayac);
    await saglayici.disconnect().catch(() => {});
  }
}

async function ucretVeBakiye(api, tx, adres) {
  const ucret = Number((await tx.paymentInfo(adres)).partialFee.toBigInt()) / 1e18;
  const bakiye = Number((await api.query.system.account(adres)).data.free.toBigInt()) / 1e18;
  return { ucret, bakiye };
}

function harcamaTutari({ ucret, bakiye }) {
  if (ucret > MAX_ACILIS_UCRETI) return 0;
  const tutar = Math.min(Math.floor((bakiye - UCRET_KATI * ucret - SABIT_PAY) * 10) / 10, harcamaTavani(bakiye));
  // Elde tutma kuralı: harcamadan sonra en az ELDE_TUT FLOP kalmalı; kalmayacaksa harcama yapılmaz
  // (tutar küçültülerek zorlanmaz).
  if (bakiye - tutar - UCRET_KATI * ucret < ELDE_TUT) return 0;
  return tutar >= MIN_HARCAMA ? tutar : 0;
}

function kurtarmaUygun({ ucret, bakiye }) {
  return ucret <= KURTARMA_UCRET_SINIRI && bakiye < KURTARMA_UST_BAKIYE && bakiye >= KURTARMA_PAYI * ucret + KURTARMA_TUTAR + ASGARI_BAKIYE;
}

function kurtarmaHakkiVar(d) {
  return !d.rutin && (d.kurtarmaSayisi ?? 0) < KURTARMA_SINIRI && Date.now() - (d.kurtarmaSon ?? 0) >= KURTARMA_ARA_DK * 60 * 1000;
}

// Emaneti kilitli kalabilecek iki durum vardır; her birinin iade komutu ve son süresi farklıdır:
//   Open       -> oturum açıldı ama kapanmadı: süre dolunca "timeout"
//   PendingAck -> madenci onay vermedi: onay süresi dolunca "expireForceOpen"
// Başka durumda (kanal yok ya da kapanmış) null döner.
function iadeBilgisi(k) {
  const sayi = (s) => BigInt(String(s).replaceAll(',', ''));
  if (k?.state === 'Open') return { komut: 'timeout', sonBlok: sayi(k.openedAt) + sayi(k.sla.maxDuration) };
  if (k?.state?.PendingAck) return { komut: 'expireForceOpen', sonBlok: sayi(k.state.PendingAck.ackDeadline) };
  return null;
}

async function takiliKanaliCoz(d, pair) {
  await zincir(async (api) => {
    const hash = await api.rpc.chain.getFinalizedHead();
    const baslik = await api.rpc.chain.getHeader(hash);
    const kanal = d.takiliKanal;
    const at = await api.at(hash);
    const k = (await at.query.computeChannel.channels(kanal)).toHuman();
    const iade = iadeBilgisi(k);
    if (!iade) {
      if (k?.state !== 'Closed' && !k?.state?.Closed) {
        log('Kanalın kesin sonucu bekleniyor: ' + kanal, true);
        return;
      }
      if (d.acilisBloku != null) {
        // İlk kesin kapanış bloğunu bul. Kapalı kanal iade de olabilir.
        let lo = d.acilisBloku, hi = Number(baslik.number.toString());
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          const view = await api.at(await api.rpc.chain.getBlockHash(mid));
          const state = (await view.query.computeChannel.channels(kanal)).toHuman()?.state;
          if (state === 'Closed' || state?.Closed) hi = mid;
          else lo = mid + 1;
        }
        const view = await api.at(await api.rpc.chain.getBlockHash(hi));
        const events = await view.query.system.events();
        const terminal = events.find(({event:e}) => e.section === 'computeChannel'
          && ['Settled','TimedOutRefunded','ForceOpenExpired','AuditDataForfeited'].includes(e.method)
          && e.data[0].toHex() === kanal);
        if (!terminal) return log('Kapanış olayı doğrulanamadı, takip sürüyor.', true);
        const e = terminal.event;
        d.harcandi = e.method === 'Settled' && BigInt(e.data[1].toString()) > 0n;
        log('Kesinleşen kanal sonucu: ' + e.method + ' ' + kanal);
        // "Harcama başarısız" diye sayılan kanal sonradan kesinleştiyse o hata geri alınır.
        if (d.harcandi && d.hatalar.length) d.hatalar.pop();
      }
      d.takiliKanal = null;
      delete d.acilisBloku;
      return;
    }
    if (BigInt(baslik.number.toString()) <= iade.sonBlok) {
      log('Kilitli kanalın süresi dolmadı, iade için bekleniyor.', true);
      return;
    }
    if (k.agent !== pair.address) throw new Error('DUR: kanalın sahibi bu cüzdan değil.');
    const tx = api.tx.computeChannel[iade.komut](d.takiliKanal);
    const { ucret, bakiye } = await ucretVeBakiye(api, tx, pair.address);
    // Ücret ödendikten sonra hesapta zincirin asgari bakiyesi kalmalı.
    const asgari = Number(api.consts.balances.existentialDeposit.toBigInt()) / 1e18;
    if (ucret > MAX_ACILIS_UCRETI || ucret > bakiye - asgari) {
      log(`İade bekliyor: iade ücreti ${ucret.toFixed(3)}, bakiye ${bakiye.toFixed(3)}.`, true);
      return;
    }
    await new Promise((tamam, red) => {
      tx.signAndSend(pair, (r) => {
        if (!r.status.isFinalized) return;
        if (r.dispatchError) red(new Error('iade reddedildi: ' + r.dispatchError.toString()));
        else if (refundEvent(r.events, kanal, iade.komut)) tamam();
        else red(new Error('İade olayı doğrulanamadı.'));
      }).catch(red);
    });
    delete d.acilisBloku;
    log('Açık kalan kanalın emaneti geri alındı.');
    d.takiliKanal = null;
  });
}

// --- Harcama -------------------------------------------------------------
const MADENCI_LISTESI = process.env.FLOP_MINER_LIST || 'https://m1.flop.outcrop.vc/api/miners';

function kosullar(budget, kurtarma, tek) {
  return {
    budget, modules,
    feeLimit: kurtarma ? KURTARMA_UCRET_SINIRI : tek ? TEK_UCRET_SINIRI : MAX_ACILIS_UCRETI,
    allowed: o => kurtarma ? kurtarmaUygun(o) :
      o.bakiye >= budget + ELDE_TUT + UCRET_KATI * o.ucret && budget <= harcamaTavani(o.bakiye),
  };
}

async function olc(address, d, tek = false) {
  return zincir(async api => {
    const {data} = await api.query.system.account(address);
    const bakiye = Number(data.free.toBigInt() - data.frozen.toBigInt()) / 1e18;
    const normal = d.hatalar.filter(t => Date.now() - t < 24 * SAAT).length < GUNLUK_HATA_SINIRI
      ? harcamaTutari({bakiye, ucret:MAX_ACILIS_UCRETI}) : 0;
    const kurtarma = !tek && !normal && kurtarmaHakkiVar(d) && bakiye < KURTARMA_UST_BAKIYE;
    const budget = kurtarma ? KURTARMA_TUTAR : tek && normal ? TEK_TUTAR : normal;
    if (!budget) return null;
    let list;
    if (process.env.FLOP_MINER) {
      list = [{miner:MINER, endpoint:ENDPOINT, model:MODEL, indexerUrl:INDEXER || ENDPOINT}];
    } else {
      const r = await fetch(MADENCI_LISTESI, {signal:AbortSignal.timeout(15000), redirect:'error'});
      if (!r.ok) throw Error('Madenci listesi alınamadı.');
      list = candidates(await r.json(),budget,INDEXER);
    }
    for (const config of list.slice(0,5)) {
      try {
        const quote = await session({...kosullar(budget,kurtarma,tek), api, config,
          signer:{address}, prompt:SORULAR[0]});
        return {...quote,kurtarma,tek};
      } catch (e) {
        if (e.code === 'ERR_MODULE_NOT_FOUND' || e instanceof TypeError && !e.cause) throw e;
        // Bir sonraki aday yalnızca salt okunur kontrolde denenir.
      }
    }
    return null;
  });
}

async function harca(o, pair, d) {
  const nabiz = setInterval(nabizYaz, 30000);
  try {
    const result = await zincir(api => session({
      ...kosullar(o.budget,o.kurtarma,o.tek), api, config:o.config, signer:pair,
      prompt:SORULAR[Math.floor(Math.random() * SORULAR.length)],
      stopped:() => existsSync(DUR) || d.takiliKanal || d.harcandi,
      record(id, block) {
        d.takiliKanal = id;
        d.acilisBloku = block;
        durumYaz(d);
      },
    }), null);
    if (result.basarili) {
      d.takiliKanal = null;
      delete d.acilisBloku;
      d.harcandi = true;
      durumYaz(d);
    }
    return result;
  } catch (e) {
    if (e.message.startsWith('DUR:')) throw e;
    return {basarili:false, gonderilmedi:!d.takiliKanal,
      mesaj:d.takiliKanal ? 'Kanal takibe alındı.' : 'Son teklif veya ücret kontrolü geçilemedi.'};
  } finally {
    clearInterval(nabiz);
  }
}


function kuyruktanAl() {
  if (!existsSync(IADE_KUYRUK)) return null;
  const satirlar = readFileSync(IADE_KUYRUK, 'utf8').split(/\r?\n/).map((x) => x.trim()).filter((x) => /^0x[0-9a-fA-F]{64}$/.test(x));
  const ilk = satirlar.shift() ?? null;
  if (satirlar.length) writeFileSync(IADE_KUYRUK, satirlar.join('\n') + '\n');
  else rmSync(IADE_KUYRUK, { force: true });
  if (ilk) log(`İade kuyruğundan kanal alındı: ${ilk.slice(0, 10)}…`);
  return ilk;
}

// --- Faucet --------------------------------------------------------------
async function faucetDene(d, pair) {
  const al = async (url, secenek) => {
    const r = await fetch(url, { ...secenek, redirect: 'error', signal: AbortSignal.timeout(secenek ? 180000 : 30000) });
    const metin = await r.text();
    let govde;
    try { govde = JSON.parse(metin); } catch { govde = {}; }
    return { ok: r.ok, status: r.status, govde };
  };
  const ag = await al(`${FAUCET}/chain`);
  if (!ag.ok || ag.govde.network !== 'testnet' || ag.govde.genesisHash !== GENESIS) {
    log('Faucet doğrulanamadı, talep gönderilmedi.', true);
    return;
  }
  // Sonuçlanmamış talep numarası aynen kullanılır (iki kez ödeme olmasın).
  const eski = existsSync(CLAIM) ? readJson(CLAIM) : null;
  // Kesin sonuçlanan talepten sonra (başarı, transfer_failed, reddedilen istek) yeni numara imzalanır.
  const tekrarlanabilir = eski && (!eski.yanit || eski.yanit.queue === 'busy' || eski.yanit.reason === 'daily_cap' || eski.http === 0);
  const nonce = tekrarlanabilir ? eski.nonce : String(Date.now());
  const mesaj = `flop-faucet-agent/v1|${GENESIS}|${pair.address}|${nonce}`;
  const signature = '0x' + Buffer.from(pair.sign(new TextEncoder().encode(mesaj))).toString('hex');
  writeFileSync(CLAIM, JSON.stringify({ nonce, address: pair.address }, null, 2));
  const r = await al(FAUCET + CLAIM_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: pair.address, nonce, signature }),
  });
  writeFileSync(CLAIM, JSON.stringify({ nonce, address: pair.address, http: r.status, yanit: r.govde }, null, 2));
  if (r.ok && r.govde.success) {
    d.sonGrant = Date.now();
    d.harcandi = false;
    log(`FAUCET: ${r.govde.amount} FLOP geldi (tx ${r.govde.txHash}).`);
  } else if (r.govde.reason === 'agent_spend_missing') {
    d.harcandi = false;
    log('Faucet önce harcama istiyor.');
  } else if (r.govde.action === 'retry_later' || [502, 503, 504].includes(r.status)) {
    const sn = Math.max(Number(r.govde.retryAfterSeconds) || 60, 60);
    d.faucetBekle = Date.now() + sn * 1000;
    log('Faucet meşgul/beklemede, yeniden denenecek.', true);
  } else {
    d.faucetBekle = Date.now() + SAAT;
    log(`Faucet reddetti (HTTP ${r.status}, ${r.govde.reason ?? r.govde.error ?? '?'}), 1 saat sonra.`);
  }
}

// --- Döngü ---------------------------------------------------------------
async function dongu(pair) {
  let uygunSayisi = 0;
  log('Otomatik döngü başladı.');
  while (!existsSync(DUR)) {
    const d = durumOku();
    try {
      if (existsSync(SIFIRLA)) {
        d.hatalar = [];
        rmSync(SIFIRLA, { force: true });
        log('Günlük hata sayacı istek üzerine sıfırlandı.');
      }
      if (!d.takiliKanal) d.takiliKanal = kuyruktanAl();
      if (d.takiliKanal) await takiliKanaliCoz(d, pair);
      d.hatalar = d.hatalar.filter((t) => Date.now() - t < 24 * SAAT);
      if (!d.takiliKanal && !d.harcandi) {
        const o = await olc(pair.address, d);
        uygunSayisi = o ? uygunSayisi + 1 : 0;
        if (!o) {
          log('Bekleniyor: uygun ücret, bakiye ve doğrulanmış teklif bir arada bulunamadı.', true);
        } else if (o.kurtarma || uygunSayisi >= 3) {
          uygunSayisi = 0;
          const {budget:tutar, kurtarma} = o;
          if (kurtarma) {
            d.kurtarmaSayisi = (d.kurtarmaSayisi ?? 0) + 1; // gönderimden ÖNCE yazılır: yarıda kesilse de hak düşer
            d.kurtarmaSon = Date.now();
            durumYaz(d);
            log(`KURTARMA DENEMESİ ${d.kurtarmaSayisi}/${KURTARMA_SINIRI}.`);
          }
          log(`Harcama gönderiliyor: ${tutar.toFixed(1)} FLOP (açılış ücreti ${o.ucret.toFixed(2)}, bakiye ${o.bakiye.toFixed(2)}).`);
          const s = await harca(o, pair, d);
          if (s.basarili) {
            d.harcandi = true;
            log(`HARCAMA BAŞARILI: ${tutar.toFixed(1)} FLOP (settle ${s.settle}).`);
            if (!kurtarma && !d.rutin) {
              d.rutin = true;
              log('Rutine geçildi: kurtarma harcaması kalıcı olarak devreden çıktı.');
            }
          } else if (s.gonderilmedi) {
            // Hiçbir şey gönderilmedi: hak geri verilir, 5 dakika sonra yeniden denenir.
            if (kurtarma) {
              d.kurtarmaSayisi -= 1;
              d.kurtarmaSon = Date.now() - (KURTARMA_ARA_DK - 5) * 60 * 1000;
            }
            log(`Gönderilemedi, para gitmedi (${s.mesaj}). 5 dakika sonra yeniden denenecek.`);
          } else {
            d.hatalar.push(Date.now());
            log(`Harcama başarısız: ${s.mesaj ?? 'bilinmeyen hata'}`);
          }
        }
      }

      if (!d.takiliKanal && d.harcandi && Date.now() - d.sonGrant >= 24 * SAAT && Date.now() >= d.faucetBekle) {
        await faucetDene(d, pair);
      }
    } catch (e) {
      log('Geçici hata: ' + e.message, true);
      if (e.message.startsWith('DUR:')) { durumYaz(d); break; }
    }
    durumYaz(d);
    writeFileSync(PIDF, JSON.stringify({ pid: process.pid, nabiz: Date.now() }));
    await uyu(KONTROL_SN * 1000);
  }
  bitir();
}

function bitir() {
  log('Otomatik döngü durdu.');
  rmSync(PIDF, { force: true });
  rmSync(DUR, { force: true });
  process.exit(0);
}

const nabizYaz = () => writeFileSync(PIDF, JSON.stringify({ pid: process.pid, nabiz: Date.now() }));

// --- Tek deneme ------------------------------------------------------------
// Başarılıysa normal döngüye geçer (faucet talebi orada yapılır); başarısızsa sistem durur.
async function tekDeneme(pair) {
  const d = durumOku();
  if (d.harcandi || d.takiliKanal || existsSync(IADE_KUYRUK) && readFileSync(IADE_KUYRUK,'utf8').trim()) {
    log('Tek deneme atlandı: önceki harcama ya da kanal henüz sonuçlanmamış. Normal döngü çalışıyor.');
    return dongu(pair);
  }
  log(`TEK DENEME bekliyor: ücret ${TEK_UCRET_SINIRI} FLOP ya da altına inince ${TEK_TUTAR} FLOP gönderilecek.`);
  let o = null;
  while (!o && !existsSync(DUR)) {
    try {
      nabizYaz();
      o = await olc(pair.address, d, true);
      if (!o) await uyu(KONTROL_SN * 1000);
    } catch (e) {
      log('Geçici hata: ' + e.message, true);
      if (e.message.startsWith('DUR:')) break;
      await uyu(5000);
    }
  }
  if (!o || existsSync(DUR)) return bitir();
  log(`Harcama gönderiliyor: ${TEK_TUTAR} FLOP (açılış ücreti ${o.ucret.toFixed(2)}, bakiye ${o.bakiye.toFixed(2)}).`);
  const s = await harca(o, pair, d);
  if (s.basarili) {
    d.harcandi = true;
    durumYaz(d);
    log(`HARCAMA BAŞARILI: ${TEK_TUTAR} FLOP (settle ${s.settle}).`);
    return dongu(pair);
  }
  if (!s.gonderilmedi) d.hatalar.push(Date.now());
  log(`Harcama başarısız: ${s.mesaj ?? 'bilinmeyen hata'}`);

  durumYaz(d);
  log('TEK DENEME BAŞARISIZ, yeni deneme yapılmayacak.');
  bitir();
}

// --- Başlatma ------------------------------------------------------------
function calisiyorMu() {
  if (!existsSync(PIDF)) return false;
  try { process.kill(readJson(PIDF).pid, 0); return true; } catch { return false; }
}

async function cuzdanAc(sifre) {
  const { Keyring } = await import('@polkadot/keyring');
  const { cryptoWaitReady } = await import('@polkadot/util-crypto');
  await cryptoWaitReady();
  const pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).createFromJson(readJson(WALLET));
  pair.decodePkcs8(sifre);
  return pair;
}

function sifreSor() {
  return new Promise((coz) => {
    if (!process.stdin.isTTY) throw new Error('Bu komutu kendi terminalinde çalıştır.');
    process.stdout.write('Cüzdan şifresi (görünmez): ');
    let deger = '';
    const veri = (parca) => {
      for (const c of parca) {
        if (c === '\r' || c === '\n') {
          process.stdin.off('data', veri);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdout.write('\n');
          return coz(deger);
        }
        if (c === '\u0003') process.exit(1);
        if (c === '\u0008' || c === '\u007f') deger = deger.slice(0, -1);
        else deger += c;
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
    process.stdin.on('data', veri);
  });
}

async function main(komut) {
  if (komut === '--isci') {
    let sifre = '';
    process.stdin.setEncoding('utf8');
    for await (const parca of process.stdin) sifre += parca;
    const calistir = process.argv[3] === 'tek' ? tekDeneme : dongu;
    return calistir(await cuzdanAc(sifre));
  }
  if (komut === 'durum') {
    console.log(calisiyorMu() ? 'ÇALIŞIYOR' : 'ÇALIŞMIYOR');
    if (existsSync(KAYIT)) console.log(readFileSync(KAYIT, 'utf8').trim().split('\n').slice(-12).join('\n'));
    return;
  }
  if (komut === 'durdur') {
    if (!calisiyorMu()) return console.log('Zaten çalışmıyor.');
    writeFileSync(DUR, '');
    return console.log('Durdurma istendi; en geç 1 dakika içinde (süren işlem bitince) duracak.');
  }
  if (komut === 'iade') {
    const k = process.argv[3] ?? '';
    if (!/^0x[0-9a-fA-F]{64}$/.test(k)) return console.log('Kullanım: node otomatik.mjs iade 0x<64 haneli kanal numarası>');
    appendFileSync(IADE_KUYRUK, k + '\n');
    return console.log('İade kuyruğuna eklendi. Döngü sıradaki turda kanalı kontrol eder, süresi dolunca emaneti geri alır.');
  }
  if (komut === 'sifirla') {
    writeFileSync(SIFIRLA, '');
    return console.log('Günlük hata sayacı döngünün sıradaki turunda sıfırlanacak.');
  }
  if (komut === 'deneme') {
    const adres = process.env.FLOP_PROBE_ADDRESS || readJson(WALLET).address;
    const o = await olc(adres, durumOku());
    console.log(o ? ['Doğrulandı',o.config.endpoint,'ücret',o.ucret,'bakiye',o.bakiye,'tutar',o.budget].join(' ')
      : 'Bekleniyor: uygun ücret, bakiye ve doğrulanmış teklif bir arada bulunamadı.');
    console.log('Salt okunur kontrol tamamlandı, hiçbir şey gönderilmedi.');
    process.exit(0);
  }
  if (komut && komut !== 'tek') return console.log('Kullanım: node otomatik.mjs [tek | durum | durdur | deneme | iade <kanal> | sifirla]');
  if (calisiyorMu()) return console.log('Zaten çalışıyor. Bakmak için: node otomatik.mjs durum');
  const sifre = await sifreSor();
  await cuzdanAc(sifre); // yanlış şifre burada hata verir
  rmSync(DUR, { force: true });
  const isci = spawn(process.execPath, [fileURLToPath(import.meta.url), '--isci', ...(komut ? [komut] : [])],
    { detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  writeFileSync(PIDF, JSON.stringify({ pid: isci.pid, nabiz: Date.now() }));
  isci.stdin.end(sifre, () => {
    isci.unref();
    console.log('Arka planda başladı. Bu pencereyi kapatabilirsin.');
    console.log('Bakmak için: node otomatik.mjs durum   |   Durdurmak için: node otomatik.mjs durdur');
  });
}

// Arka plan sürecinin ekranı yok: çökerse sebep kayda yazılır.
process.on('uncaughtException', (e) => { try { log('ÇÖKTÜ: ' + (e?.stack ?? e)); } finally { process.exit(1); } });
main(process.argv[2]).catch((e) => { log('HATA: ' + (e?.stack ?? e.message)); console.error('Hata:', e.message); process.exitCode = 1; });
