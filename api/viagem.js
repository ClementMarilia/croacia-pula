import { createHash, timingSafeEqual } from 'node:crypto';
import { BlobPreconditionFailedError, get, put } from '@vercel/blob';

const pathname = 'pula-shared-trip.json';
const access = 'private';
const votes = new Set(['', 'forum', 'kastel', 'jantar']);
const budgets = new Set(['fast', 'coast', 'mixed', 'reverse', 'manual']);
const roadCosts = new Set(['consumption', 'fuel', 'italy', 'croatia', 'fastKm', 'coastKm']);
const costs = new Set(['Hospedagem', 'Transporte', 'Alimentação', 'Passeios', 'Extras']);

function authorized(header, expectedHash) {
  const match = /^Bearer ([A-Za-z0-9_-]{32})$/.exec(header || '');
  if (!match || !/^[a-f0-9]{64}$/.test(expectedHash || '')) return false;
  const digest = createHash('sha256').update(match[1]).digest();
  return timingSafeEqual(digest, Buffer.from(expectedHash, 'hex'));
}

function validField(key, value) {
  if (key === 'decision' || /^votes\.[01]$/.test(key)) return votes.has(value);
  if (key === 'budgetRoute') return budgets.has(value);
  if (/^checks\.(?:[0-9]|1[01])$/.test(key)) return typeof value === 'boolean';
  if (key.startsWith('costs.') && costs.has(key.slice(6))) {
    return value === null || (Number.isInteger(value) && value >= 0 && value <= 99_999_900);
  }
  if (key === 'road.start' || key === 'road.end') return typeof value === 'string' && value.length <= 240;
  if (key.startsWith('road.costs.') && roadCosts.has(key.slice(11))) {
    return typeof value === 'string' && (value === '' || /^\d{1,7}(?:\.\d{1,6})?$/.test(value));
  }
  return false;
}

async function readTrip() {
  const file = await get(pathname, { access, useCache: false });
  if (!file) return { data: JSON.parse(process.env.PULA_INITIAL_ADDRESSES || '{}'), etag: null };
  if (file.statusCode !== 200 || !file.stream) throw new Error('Trip read failed');
  return { data: await new Response(file.stream).json(), etag: file.blob.etag };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!['GET', 'PATCH'].includes(req.method)) {
    res.setHeader('Allow', 'GET, PATCH');
    return res.status(405).json({ error: 'method' });
  }
  if (!process.env.PULA_ACCESS_HASH) return res.status(503).json({ error: 'configuration' });
  if (!authorized(req.headers.authorization, process.env.PULA_ACCESS_HASH)) {
    return res.status(401).json({ error: 'access' });
  }
  try {
    if (req.method === 'GET') return res.status(200).json((await readTrip()).data);
    const patch = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (!patch || Array.isArray(patch) || typeof patch !== 'object'
      || Object.keys(patch).length > 32
      || !Object.entries(patch).every(([key, value]) => validField(key, value))) {
      return res.status(400).json({ error: 'fields' });
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await readTrip();
      const data = { ...current.data, ...patch };
      try {
        await put(pathname, JSON.stringify(data), {
          access, contentType: 'application/json',
          ...(current.etag ? { allowOverwrite: true, ifMatch: current.etag } : {}),
        });
        return res.status(200).json(data);
      } catch (error) {
        const createdConcurrently = !current.etag && /already exists/i.test(error.message || '');
        if (!(error instanceof BlobPreconditionFailedError) && !createdConcurrently) throw error;
      }
    }
    return res.status(409).json({ error: 'retry' });
  } catch (error) {
    console.error('Pula sync failed:', error.name);
    return res.status(503).json({ error: 'storage' });
  }
}
