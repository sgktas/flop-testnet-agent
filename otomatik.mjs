// FLOP TESTNET otomatik döngü: ücret uygunsa harcar, sonra faucet'ten yeni test FLOP ister.
// Komutlar:
//   node otomatik.mjs          -> şifreyi BİR KEZ sorar, görünmez bir süreç olarak arka planda çalışır
//   node otomatik.mjs tek      -> ücret düşük olunca TEK 0.6 FLOP denemesi; başarısızsa durur, başarılıysa normal döngü
//   node otomatik.mjs durum    -> çalışıyor mu, son kayıtlar
//   node otomatik.mjs durdur   -> en geç 1 dakikada (süren işlem bittikten sonra) durur
//   node otomatik.mjs deneme   -> salt okunur tek kontrol, şifre istemez, hiçbir şey göndermez
// Şifre diske yazılmaz; yalnız çalışan sürecin belleğinde durur. Bilgisayar kapanınca yeniden başlatılır.

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// --- Ayarlar -------------------------------------------------------------
// Madenci: ortam değişkenleriyle değiştirilebilir. Varsayılan, test edildiği topluluk madencisi (Outcrop m26).
// Hepimiz aynı madenciye yüklenmeyelim: güncel liste https://m1.flop.outcrop.vc/api/miners
// ve https://testnet.flopscan.io (çevrimiçi madenciler).
let MINER = process.env.FLOP_MINER || '5CXs5ahxjhRuYHFi2XLgG7oic9woYFMVNPTzEdcr2nbSYtmD';
let ENDPOINT = process.env.FLOP_ENDPOINT || 'https://m26.flop.outcrop.vc';
let INDEXER = process.env.FLOP_INDEXER_URL || null; // imzalı teklif dizini; boşsa madenci adresi kullanılır
let MODEL = process.env.FLOP_MODEL || 'qwen/qwen3-14b';
const MAX_ACILIS_UCRETI = 0.05; // FLOP; kanal açma ücreti bunun üstündeyse beklenir (normali ≈0.01)
const UCRET_KATI = 2.5;        // açılış + kapanış + dalgalanma payı (ücretin katı)
const SABIT_PAY = 0.3;         // FLOP
const MIN_HARCAMA = 0.6;       // FLOP; faucet yenilemesi madenci payı ≥0.425 istiyor (0.6 × %85 = 0.51)
const MAX_HARCAMA = 1.0;       // FLOP; KURAL: harcama küçük ve sabit, bakiyeyle büyümez
const ELDE_TUT = 3.0;          // FLOP; harcamadan sonra bakiye bunun altına düşecekse harcama yapılmaz
const GUNLUK_HATA_SINIRI = 2;  // 24 saatte bu kadar başarısız harcamadan sonra beklenir
const KONTROL_SN = 60;
// "tek" komutu: ücret saniyede bir okunur, uygun görülür görülmez TEK bir küçük harcama gönderilir.
const TEK_UCRET_SINIRI = 0.05; // FLOP
const TEK_TUTAR = 0.6;         // FLOP
// Başlangıç/kurtarma: bakiye ELDE_TUT altındaysa (ör. ilk talepten gelen 1 FLOP), musluğu açacak
// TEK küçük harcama, yalnız ücret çok düşükken ve sınırlı sayıda denenir.
const KURTARMA_TUTAR = 0.6;      // FLOP
const KURTARMA_UST_BAKIYE = ELDE_TUT + 1; // FLOP; yalnız bakiye bunun altındayken (normal harcamanın yapamadığı aralık)
const KURTARMA_PAYI = 1.3;       // açılış ücretinin katı (gönderim sırasında artış payı)
const KURTARMA_UCRET_SINIRI = 0.02; // FLOP; açılış ücreti bunun üstündeyse denenmez
const KURTARMA_SINIRI = 3;          // toplam deneme hakkı (otomatik-durum.json'daki kurtarmaSayisi)
const KURTARMA_ARA_DK = 30;         // iki deneme arasında en az bu kadar dakika
const ASGARI_BAKIYE = 0.01;      // FLOP; zincirin hesapta kalmasını istediği tutar
const IADE_UCRET_SINIRI = 0.5;   // FLOP; takılı kanal iadesinin ücreti bunun üstündeyse beklenir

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
const CLI = join(BURA, 'node_modules', '@flop-labs', 'cli', 'dist', 'cli.js');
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
      new Promise((_, red) => { sayac = setTimeout(() => red(new Error('zincir yanıt vermedi')), sureMs); }),
    ]);
  } finally {
    clearTimeout(sayac);
    await saglayici.disconnect().catch(() => {});
  }
}

// Yalnız ücret tahmini için örnek çağrı; imzalanmaz, gönderilmez.
function ornekAcilis(api) {
  const model = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce';
  return api.tx.computeChannel.forceOpen(
    MINER, model, model,
    '0xe991156ea50360c72a72245ce48f13dda2b4fb5a3abf146872abe93b2c0587a9', 'BF16',
    '0x74e9d456ac55e93523e20f3a0012c883a18a61c1c23888593ac37b3a297c8838',
    { maxTurns: '1', maxDuration: '1200', reattestEvery: '1' },
    '8000000000000000000', '2226815649001021430');
}

async function ucretVeBakiye(api, tx, adres) {
  const ucret = Number((await tx.paymentInfo(adres)).partialFee.toBigInt()) / 1e18;
  const bakiye = Number((await api.query.system.account(adres)).data.free.toBigInt()) / 1e18;
  return { ucret, bakiye };
}

async function olc(adres) {
  return zincir((api) => ucretVeBakiye(api, ornekAcilis(api), adres));
}

// Tek deneme için: tek bağlantı üzerinden saniyede bir okur, uygun anı görünce döner.
// Durdurma istenirse ya da "bitis" zamanı geçerse null döner.
async function uygunAniBekle(adres, { bitis = Infinity, nabiz = () => {} } = {}) {
  const { ApiPromise, WsProvider } = await import('@polkadot/api');
  const saglayici = new WsProvider(RPC, 5000, {}, 60000);
  try {
    const api = await ApiPromise.create({ provider: saglayici, noInitWarn: true });
    if (api.genesisHash.toHex() !== GENESIS) throw new Error('DUR: zincir kimliği beklenen testnet değil.');
    const tx = ornekAcilis(api);
    let madenciZamani = 0;
    let madenciVar = false;
    while (!existsSync(DUR) && Date.now() < bitis) {
      // Madenci önceden kontrol edilir ki uygun an gelince gönderim gecikmesin.
      if (Date.now() - madenciZamani > 60000) {
        madenciVar = await madenciAyakta();
        madenciZamani = Date.now();
        nabiz();
      }
      const o = await ucretVeBakiye(api, tx, adres);
      if (madenciVar && o.ucret <= TEK_UCRET_SINIRI && o.bakiye >= o.ucret + TEK_TUTAR + SABIT_PAY) return o;
      await uyu(1000);
    }
    return null;
  } finally {
    await saglayici.disconnect().catch(() => {});
  }
}

function harcamaTutari({ ucret, bakiye }) {
  if (ucret > MAX_ACILIS_UCRETI) return 0;
  const tutar = Math.min(Math.floor((bakiye - UCRET_KATI * ucret - SABIT_PAY) * 10) / 10, MAX_HARCAMA);
  // Elde tutma kuralı: harcamadan sonra en az ELDE_TUT FLOP kalmalı; gerekirse tutar küçülür.
  const sinir = Math.floor((bakiye - UCRET_KATI * ucret - ELDE_TUT) * 10) / 10;
  const son = Math.min(tutar, sinir);
  return son >= MIN_HARCAMA ? son : 0;
}

function kurtarmaUygun({ ucret, bakiye }) {
  return ucret <= KURTARMA_UCRET_SINIRI && bakiye < KURTARMA_UST_BAKIYE && bakiye >= KURTARMA_PAYI * ucret + KURTARMA_TUTAR + ASGARI_BAKIYE;
}

function kurtarmaHakkiVar(d) {
  return (d.kurtarmaSayisi ?? 0) < KURTARMA_SINIRI && Date.now() - (d.kurtarmaSon ?? 0) >= KURTARMA_ARA_DK * 60 * 1000;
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
    const k = (await api.query.computeChannel.channels(d.takiliKanal)).toHuman();
    const iade = iadeBilgisi(k);
    if (!iade) {
      log(`Kanal ${d.takiliKanal.slice(0, 10)}… için iade edilecek emanet yok, takip bitti.`);
      d.takiliKanal = null;
      return;
    }
    const baslik = await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead());
    if (BigInt(baslik.number.toString()) <= iade.sonBlok) {
      log('Kilitli kanalın süresi dolmadı, iade için bekleniyor.', true);
      return;
    }
    if (k.agent !== pair.address) throw new Error('DUR: kanalın sahibi bu cüzdan değil.');
    const tx = api.tx.computeChannel[iade.komut](d.takiliKanal);
    const { ucret, bakiye } = await ucretVeBakiye(api, tx, pair.address);
    // Ücret ödendikten sonra hesapta zincirin asgari bakiyesi kalmalı.
    const asgari = Number(api.consts.balances.existentialDeposit.toBigInt()) / 1e18;
    if (ucret > IADE_UCRET_SINIRI || ucret > bakiye - asgari) {
      log(`İade bekliyor: iade ücreti ${ucret.toFixed(3)}, bakiye ${bakiye.toFixed(3)}.`, true);
      return;
    }
    await new Promise((tamam, red) => {
      tx.signAndSend(pair, (r) => {
        if (r.dispatchError) red(new Error('iade reddedildi: ' + r.dispatchError.toString()));
        else if (r.status.isInBlock || r.status.isFinalized) tamam();
      }).catch(red);
    });
    log('Açık kalan kanalın emaneti geri alındı.');
    d.takiliKanal = null;
  });
}

// --- Harcama -------------------------------------------------------------
// Her harcamadan önce Outcrop listesinden o an boş yeri olan, teklifi 1 FLOP sınırına uyan madenci seçilir.
// Uygun madenci yoksa false döner ve harcama yapılmaz (dolu madencide kanal reddedilir, ücret yanar).
// Liste okunamazsa ayarlardaki madenci kullanılır.
const MADENCI_LISTESI = process.env.FLOP_MINER_LIST || 'https://m1.flop.outcrop.vc/api/miners';
async function madenciSec() {
  if (process.env.FLOP_MINER) return true; // elle seçilmişse dokunma
  try {
    const r = await fetch(MADENCI_LISTESI, { signal: AbortSignal.timeout(15000) });
    const govde = await r.json();
    const liste = govde.miners ?? [];
    const uygun = liste
      .filter((m) => m.ready && m.offerAvailable && !m.gasPaused && m.status === 'ready'
        && Number(m.offerMinEscrowFlop) <= MAX_HARCAMA && (m.free_slots ?? 0) >= 2
        && (m.realSuccessRate6h ?? 0) >= 50
        // Liste dışarıdan geliyor: değerler sıkı kalıplarla doğrulanır (CLI'a bayrak sızmasın, kayıt bozulmasın).
        && /^5[1-9A-HJ-NP-Za-km-z]{46,47}$/.test(String(m.miner))
        && /^https:\/\/m\d{1,3}\.flop\.outcrop\.vc$/.test(String(m.endpoint))
        && /^[A-Za-z0-9][\w.\/-]{0,63}$/.test(String(m.model))
        && /^[\w-]{1,16}$/.test(String(m.id)))
      .sort((x, y) => (y.free_slots - x.free_slots) || (y.realSuccessRate6h - x.realSuccessRate6h));
    if (!uygun.length) { log('Bekleniyor: 1 FLOP sınırına uyan boş madenci yok (ağ dolu).', true); return false; }
    const m = uygun[0];
    if (m.miner !== MINER) log(`Madenci seçildi: ${m.id} (${m.model}, boş yer ${Number(m.free_slots)}, en az emanet ${Number(m.offerMinEscrowFlop)}).`);
    MINER = m.miner; ENDPOINT = m.endpoint; MODEL = m.model;
    // Teklifler filonun ortak dizininde durur (madencinin kendi adresinde değil).
    if (!process.env.FLOP_INDEXER_URL && /^https:\/\/m\d{1,3}\.flop\.outcrop\.vc$/.test(String(govde.indexerUrl))) INDEXER = govde.indexerUrl;
    return true;
  } catch (e) {
    log('Madenci listesi okunamadı: ' + e.message, true);
    return true;
  }
}

async function madenciAyakta() {
  try {
    const r = await fetch(`${ENDPOINT}/session/info`, { signal: AbortSignal.timeout(15000) });
    return r.status === 401;
  } catch { return false; }
}

function harca(tutar, sifre) {
  return new Promise((coz) => {
    const soru = SORULAR[Math.floor(Math.random() * SORULAR.length)];
    const p = spawn(process.execPath, [CLI, '--network', 'testnet', '--keystore', WALLET, '--password-env', 'FLOP_PW',
      'session', 'run', '--via', 'offer', '--indexer', INDEXER || ENDPOINT, '--miner', MINER, '--endpoint', ENDPOINT, '--model', MODEL,
      '--max-duration', '1200', '--max-flop', tutar.toFixed(1), '--max-tokens', '256', '--prompt', soru, '--json'],
    { env: { ...process.env, FLOP_PW: sifre, FLOP_RPC_TIMEOUT_MS: '60000' }, windowsHide: true });
    let cikti = '';
    // Aracın tam çıktısı, her parçanın geldiği saatle birlikte ayrı bir dosyaya yazılır (şifre çıktıda yer almaz).
    const dosya = join(BURA, `oturum-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
    const yaz = (kaynak, x) => appendFileSync(dosya, `--- ${new Date().toLocaleTimeString('tr-TR')} ${kaynak}\n${sifre ? String(x).replaceAll(sifre, '***') : String(x)}\n`);
    yaz('başladı', `tutar ${tutar.toFixed(1)}, madenci ${MINER}, soru: ${soru}`);
    p.stdout.on('data', (x) => { cikti += x; yaz('stdout', x); });
    p.stderr.on('data', (x) => { cikti += x; yaz('stderr', x); });
    const sure = setTimeout(() => p.kill(), 25 * 60 * 1000);
    p.on('close', (kod) => {
      clearTimeout(sure);
      yaz('bitti', `çıkış kodu ${kod}`);
      log(`Tam çıktı: ${dosya}`);
      const al = (ad) => cikti.match(new RegExp(`"${ad}":\\s*"([^"]+)"`))?.[1] ?? null;
      const mesaj = al('message');
      // Bu iki hata zincire hiçbir şey gönderilmeden çıkar: ücret yanmaz, emanet kilitlenmez.
      const gonderilmedi = /could not connect to wss:|No channel was submitted/.test(mesaj ?? '');
      coz({ basarili: kod === 0 && al('settle_tx') !== null, settle: al('settle_tx'), kanal: al('channel'), mesaj, gonderilmedi });
    });
  });
}

// Oturum kesildiğinde araç kanal numarasını yazamayabilir. Harcamanın başladığı andan itibaren
// zincirdeki blokları tarayıp bu cüzdanın açtığı kanalı bulur (yalnız okur, hiçbir şey imzalamaz).
async function kanalBul(adres, baslangic) {
  return zincir(async (api) => {
    const hashAl = (n) => api.rpc.chain.getBlockHash(n);
    const zaman = async (n) => Number((await (await api.at(await hashAl(n))).query.timestamp.now()).toString());
    const son = Number((await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toString());
    const hedef = baslangic - 60 * 1000;
    let alt = Math.max(1, son - 30000), ust = son;
    while (ust - alt > 1) { const orta = Math.floor((alt + ust) / 2); if ((await zaman(orta)) < hedef) alt = orta; else ust = orta; }
    for (let n = alt; n <= Math.min(son, alt + 600); n++) {
      for (const { event } of await (await api.at(await hashAl(n))).query.system.events()) {
        if (event.section !== 'computeChannel' || event.method !== 'ChannelOpened') continue;
        const v = event.data.toHuman();
        if (v.agent === adres && /^0x[0-9a-fA-F]{64}$/.test(String(v.channelId))) return v.channelId;
      }
    }
    return null;
  }, 10 * 60 * 1000);
}

// Başarısız harcamanın kanalını takibe alır; araç numarayı vermediyse zincirde arar.
async function kanaliTakibeAl(d, s, adres, baslangic) {
  d.takiliKanal = s.kanal;
  if (d.takiliKanal) return;
  try {
    d.takiliKanal = await kanalBul(adres, baslangic);
  } catch (e) {
    log('Kanal zincirde aranamadı: ' + e.message);
  }
  if (d.takiliKanal) log(`Kanal zincirde bulundu, iade takibine alındı: ${d.takiliKanal.slice(0, 10)}…`);
  else log('KANAL BULUNAMADI: zincirde bu harcamaya ait açık kanal görünmüyor (gönderilmemiş olabilir).');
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
async function dongu(sifre, pair) {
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
        const o = await olc(pair.address);
        // Günlük hata sınırı normal harcamayı durdurur; kurtarmanın kendi sayacı vardır.
        const normal = d.hatalar.length < GUNLUK_HATA_SINIRI ? harcamaTutari(o) : 0;
        const kurtarma = !normal && kurtarmaHakkiVar(d) && kurtarmaUygun(o);
        const tutar = kurtarma ? KURTARMA_TUTAR : normal;
        uygunSayisi = tutar ? uygunSayisi + 1 : 0;
        if (!tutar) {
          log(`Bekleniyor: ücret yüksek ya da bakiye az (açılış ücreti ${o.ucret.toFixed(3)}, bakiye ${o.bakiye.toFixed(3)}).`, true);
        } else if (kurtarma || uygunSayisi >= 3) { // normal harcamada ücret art arda 3 ölçümde uygun olmalı
          uygunSayisi = 0;
          if (!(await madenciSec())) {
            // ağ dolu: bu turda harcama yok, bir sonraki kontrolde yeniden bakılır
          } else if (!(await madenciAyakta())) {
            log('Madenci yanıt vermiyor, ödeme gönderilmedi.', true);
          } else {
            if (kurtarma) {
              d.kurtarmaSayisi = (d.kurtarmaSayisi ?? 0) + 1; // gönderimden ÖNCE yazılır: yarıda kesilse de hak düşer
              d.kurtarmaSon = Date.now();
              durumYaz(d);
              log(`KURTARMA DENEMESİ ${d.kurtarmaSayisi}/${KURTARMA_SINIRI}.`);
            }
            log(`Harcama gönderiliyor: ${tutar.toFixed(1)} FLOP (açılış ücreti ${o.ucret.toFixed(2)}, bakiye ${o.bakiye.toFixed(2)}).`);
            const baslangic = Date.now();
            const s = await harca(tutar, sifre);
            if (s.basarili) {
              d.harcandi = true;
              log(`HARCAMA BAŞARILI: ${tutar.toFixed(1)} FLOP (settle ${s.settle}).`);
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
              await kanaliTakibeAl(d, s, pair.address, baslangic);
            }
          }
        }
      }
      if (d.harcandi && Date.now() - d.sonGrant >= 24 * SAAT && Date.now() >= d.faucetBekle) {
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
async function tekDeneme(sifre, pair) {
  const d = durumOku();
  if (d.harcandi || d.takiliKanal) {
    log('Tek deneme atlandı: önceki harcama ya da kanal henüz sonuçlanmamış. Normal döngü çalışıyor.');
    return dongu(sifre, pair);
  }
  log(`TEK DENEME bekliyor: ücret ${TEK_UCRET_SINIRI} FLOP ya da altına inince ${TEK_TUTAR} FLOP gönderilecek.`);
  let o = null;
  while (!o && !existsSync(DUR)) {
    try {
      o = await uygunAniBekle(pair.address, { nabiz: nabizYaz });
    } catch (e) {
      log('Geçici hata: ' + e.message, true);
      if (e.message.startsWith('DUR:')) break;
      await uyu(5000);
    }
  }
  if (!o) return bitir();
  log(`Harcama gönderiliyor: ${TEK_TUTAR} FLOP (açılış ücreti ${o.ucret.toFixed(2)}, bakiye ${o.bakiye.toFixed(2)}).`);
  const baslangic = Date.now();
  const s = await harca(TEK_TUTAR, sifre);
  if (s.basarili) {
    d.harcandi = true;
    durumYaz(d);
    log(`HARCAMA BAŞARILI: ${TEK_TUTAR} FLOP (settle ${s.settle}).`);
    return dongu(sifre, pair);
  }
  d.hatalar.push(Date.now());
  log(`Harcama başarısız: ${s.mesaj ?? 'bilinmeyen hata'}`);
  await kanaliTakibeAl(d, s, pair.address, baslangic);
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
    return calistir(sifre, await cuzdanAc(sifre));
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
    const adres = readJson(WALLET).address;
    const o = await olc(adres);
    const t = harcamaTutari(o) || (kurtarmaHakkiVar(durumOku()) && kurtarmaUygun(o) ? KURTARMA_TUTAR : 0);
    console.log(`Açılış ücreti: ${o.ucret.toFixed(3)} | bakiye: ${o.bakiye.toFixed(3)} | karar: ${t ? t.toFixed(1) + ' FLOP harcanır' : 'beklenir'}`);
    console.log('Madenci:', (await madenciAyakta()) ? 'ayakta' : 'yanıt vermiyor', '| CLI:', existsSync(CLI) ? 'var' : 'YOK');
    const an = await uygunAniBekle(adres, { bitis: Date.now() + 60000 });
    console.log('Tek deneme izlemesi (60 sn):', an ? `uygun an görüldü, ücret ${an.ucret.toFixed(2)}` : 'uygun an görülmedi', '(hiçbir şey gönderilmedi)');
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
