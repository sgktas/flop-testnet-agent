import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const fleetUrl = /^https:\/\/m\d{1,3}\.flop\.outcrop\.vc$/;
const hex = bytes => '0x' + Buffer.from(bytes).toString('hex');
const units = n => BigInt(Math.round(n * 1000)) * 10n ** 15n;

export function candidates(fleet, budget, index) {
  const indexerUrl = index || fleet.indexerUrl;
  if (!index && !fleetUrl.test(indexerUrl)) return [];
  return fleet.miners.filter(m => m.ready && m.offerAvailable && !m.gasPaused && m.status === 'ready'
    && Number(m.offerMinEscrowFlop) <= budget && m.free_slots >= 2 && (m.realSuccessRate6h ?? 100) >= 50
    && /^5[1-9A-HJ-NP-Za-km-z]{46,47}$/.test(m.miner) && fleetUrl.test(m.endpoint)
    && /^[A-Za-z0-9][\w./-]{0,63}$/.test(m.model))
    .sort((a,b) => (b.realSuccessRate6h ?? 0) - (a.realSuccessRate6h ?? 0) || b.free_slots - a.free_slots)
    .map(({miner,endpoint,model}) => ({miner,endpoint,model,indexerUrl}));
}

export function verifyOpen(method, args, signed, amount, block) {
  if (!['openChannelWithOffer','openChannelWithProfiledOffer'].includes(method)
    || !Buffer.from(args[1]).equals(Buffer.from(signed.minerSignature))
    || BigInt(args[5]) !== amount || signed.offer.minEscrow > amount
    || BigInt(block) + 15n >= BigInt(signed.offer.expiry)) throw Error('Teklif değişti veya süresi yetersiz.');
}

export function settled(result, id) {
  const s = result.settlement;
  // The pinned SDK returns cooperative=true only after matching the finalized Settled event and call.
  return s?.cooperative === true && s.minerPaid > 0n && s.txHash === result.settleTx
    && /^0x[\da-f]{64}$/i.test(s.txHash) && hex(result.channelId) === id && hex(s.channelId) === id;
}

export function refundEvent(events, id, command) {
  const name = command === 'timeout' ? 'TimedOutRefunded' : 'ForceOpenExpired';
  return events.some(({event:e}) => e.section === 'computeChannel' && e.method === name
    && e.data[0].toHex().toLowerCase() === id.toLowerCase());
}

export async function session({modules, api, signer, config, budget, feeLimit, prompt, allowed, record, stopped}) {
  const load = path => import(pathToFileURL(join(modules, path)).href);
  const base = '@flop-labs/sdk/dist/compute-channel/';
  const sdk = await load('@flop-labs/sdk/dist/index.js');
  const {createDirectSessionRuntime} = await load(base + 'direct-session-chain.js');
  const {channelIdV1} = await load(base + 'transcript.js');
  const {decodeAddress} = await load('@polkadot/util-crypto/index.js');
  await sdk.computeChannel.ready();
  const maxFlop = units(budget);
  const options = {...config, api, signer, maxFlop, via:'offer', maxTokens:256, prompt};
  const rt = await createDirectSessionRuntime(options);
  const identity = await rt.resolveIdentity();
  const signed = (await rt.offers(identity)).find(({offer:o}) => !o.forward && o.minEscrow <= maxFlop);
  if (!signed || !await rt.minerCalibrated()) throw Error('Teklif veya kalibrasyon geçersiz.');
  const genesisHash = api.genesisHash.toU8a();
  const account = decodeAddress(config.miner);
  await sdk.computeChannel.fetchSessionInfoEvidence(config.endpoint, {
    genesisHash, account, enclaveKey:signed.offer.enclaveKey,
    modelIdentity:{...identity,backendModelName:identity.registryModel}
  }, fetch, AbortSignal.timeout(10000));
  const id = hex(channelIdV1(genesisHash, decodeAddress(signer.address), account, signed.offer.nonce));
  // Refund submissions stay in the fee-capped loop, including SDK failure paths.
  const deferRefund = async () => { throw Error('İade döngüye bırakıldı.'); };
  const chain = record ? Object.assign(Object.create(rt.chain), {
    timeout:deferRefund, expireForceOpen:deferRefund
  }) : {};
  const preview = new Error('Salt okunur kontrol');
  let quote, submitted = false;
  try {
    const result = await sdk.runDirectSession({...options, async beforeOpen(method,args) {
      const tx = api.tx.computeChannel[method](...args);
      const [info,{data},head] = await Promise.all([
        tx.paymentInfo(signer.address), api.query.system.account(signer.address), api.rpc.chain.getHeader()
      ]);
      verifyOpen(method,args,signed,maxFlop,head.number.toString());
      const fee = BigInt(info.partialFee.toString());
      const free = BigInt(data.free.toString()) - BigInt(data.frozen.toString());
      quote = {ucret:Number(fee)/1e18, bakiye:Number(free)/1e18, config, budget};
      if (fee > units(feeLimit) || free < maxFlop + fee || !allowed(quote)) throw Error('Ücret veya bakiye sınırı.');
      if (!record) throw preview;
      if (submitted || stopped()) throw Error('Gönderim durduruldu.');
      record(id, Number(head.number.toString()));
      submitted = true;
    }}, {...rt, chain, resolveIdentity:async()=>identity, offers:async()=>[signed]});
    if (!submitted || !settled(result,id)) throw Error('Kesinleşmiş ödeme bekleniyor.');
    return {basarili:true,settle:result.settleTx,kanal:id};
  } catch (e) {
    if (e === preview) return quote;
    if (!submitted) throw e;
    return {basarili:false,kanal:id,mesaj:'Kanal sonucu kesinleşmiş bloklardan izlenecek.'};
  }
}
