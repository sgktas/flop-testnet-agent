import test from 'node:test';
import assert from 'node:assert/strict';
import { candidates, verifyOpen, settled, refundEvent } from './oturum.mjs';

const id = '0x' + '00'.repeat(32);
test('seçim gerçek bütçeye uyar ve sahte alan adını reddeder', () => {
  const m = {ready:true,offerAvailable:true,status:'ready',free_slots:2,realSuccessRate6h:80,
    miner:'5'+'A'.repeat(47),model:'a/b',endpoint:'https://m2.flop.outcrop.vc',offerMinEscrowFlop:0.7};
  const fleet = {indexerUrl:m.endpoint,miners:[m,{...m,endpoint:m.endpoint+'.example'}]};
  assert.equal(candidates(fleet,0.6).length,0);
  assert.equal(candidates(fleet,1).length,1);
});
test('açılış imzası, yöntem, tutar ve son blok kontrol edilir', () => {
  const signed = {minerSignature:[1],offer:{minEscrow:5n,expiry:50n}};
  const args = [null,[1],null,null,null,6n];
  const check = (method='openChannelWithOffer',amount=6n,head=10) => verifyOpen(method,args,signed,amount,head);
  check();
  check('openChannelWithProfiledOffer');
  assert.throws(()=>check('forceOpen'));
  assert.throws(()=>check(undefined,5n));
  assert.throws(()=>check(undefined,6n,35));
  args[1]=[2];
  assert.throws(()=>check());
});
test('zorunlu talep, yanlış kanal ve sıfır ödeme başarı sayılmaz', () => {
  const channelId = new Uint8Array(32);
  const settlement = {cooperative:false,minerPaid:1n,channelId,txHash:id};
  const r = {channelId,settlement,settleTx:id};
  assert.equal(settled(r,id),false);
  settlement.cooperative=true;
  assert.equal(settled(r,id),true);
  assert.equal(settled(r,id+'1'),false);
  settlement.minerPaid=0n;
  assert.equal(settled(r,id),false);
});
test('iade yalnızca ilgili kanal ve olayla doğrulanır', () => {
  const event = {section:'computeChannel',method:'TimedOutRefunded',data:[{toHex:()=>id}]};
  assert.equal(refundEvent([{event}],id,'timeout'),true);
  assert.equal(refundEvent([{event}],id+'1','timeout'),false);
  assert.equal(refundEvent([{event}],id,'expireForceOpen'),false);
  event.method='ForceOpenExpired';
  assert.equal(refundEvent([{event}],id,'expireForceOpen'),true);
});
