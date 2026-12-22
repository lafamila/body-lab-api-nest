import { json, Router } from 'express';
import { DOCUMENT_BYTES } from './lab-document';

export function labRequestParser() {
  // Keep Nest's default parser for unrelated routes. A directly mounted
  // jsonParser middleware would suppress its global registration by name.
  return Router()
    .put('/lab/state', json({ limit: DOCUMENT_BYTES + 65536 }))
    .post(['/import', '/admin/import'], json({ limit: '12mb' }));
}
