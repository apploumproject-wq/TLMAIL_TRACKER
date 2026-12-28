import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRequestGroupingSuggestions } from './request-grouping.ts';

function event(overrides: Partial<{
  mailboxId: string | null;
  companyName: string | null;
  mailboxEmail: string | null;
  messageId: string | null;
  internetMessageId: string | null;
  receivedAt: string | null;
  senderEmail: string | null;
  subject: string | null;
}> = {}) {
  return {
    mailboxId: 'mbx-1',
    companyName: 'AVR PLOMBERIE',
    mailboxEmail: 'avrplomberie@avrplomberie.fr',
    messageId: null,
    internetMessageId: '<one@example.test>',
    receivedAt: '2026-12-28T08:00:00.000Z',
    senderEmail: 'client@example.test',
    subject: 'Demande devis 19 rue Madeleine',
    ...overrides,
  };
}

test('regroupe en suggestion forte deux messages du même expéditeur et du même objet rapprochés', () => {
  const result = buildRequestGroupingSuggestions([
    event(),
    event({
      internetMessageId: '<two@example.test>',
      receivedAt: '2026-12-28T10:00:00.000Z',
      subject: 'RE: Demande devis 19 rue Madeleine',
    }),
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].messageCount, 2);
  assert.equal(result[0].confidence, 'forte');
  assert.match(result[0].manualReview, /aucune fusion automatique/);
});

test('ne regroupe pas deux expéditeurs différents', () => {
  const result = buildRequestGroupingSuggestions([
    event(),
    event({ internetMessageId: '<two@example.test>', senderEmail: 'autre@example.test' }),
  ]);
  assert.equal(result.length, 0);
});

test('ne regroupe pas deux objets sans similarité suffisante', () => {
  const result = buildRequestGroupingSuggestions([
    event(),
    event({ internetMessageId: '<two@example.test>', subject: 'Facture du mois de décembre' }),
  ]);
  assert.equal(result.length, 0);
});

test('dédoublonne les événements qui concernent le même identifiant Outlook', () => {
  const result = buildRequestGroupingSuggestions([event(), event()]);
  assert.equal(result.length, 0);
});

test('garde les groupes candidats en validation manuelle', () => {
  const result = buildRequestGroupingSuggestions([
    event(),
    event({ internetMessageId: '<two@example.test>', receivedAt: '2026-12-29T10:00:00.000Z' }),
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].confidence, 'probable');
});
