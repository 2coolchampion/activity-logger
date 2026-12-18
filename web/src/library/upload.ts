import { ActionError, ActionValidationError, validUploadSize } from '@activity-logger/core';
import type { Client } from './client';

export type Source = { source_id: string; source_version: string; captured_at: string; base_revision: number };
const formats = ['image/png', 'image/jpeg', 'image/avif', 'image/jxl', 'image/webp', 'audio/mp4', 'audio/x-m4a'] as const;

export function uploadMime(file: File) {
  const mime = formats.find(value => file.type === value) ??
    (/\.jxl$/i.test(file.name) && (!file.type || file.type === 'application/octet-stream') ? 'image/jxl' :
      /\.m4a$/i.test(file.name) && (!file.type || file.type === 'application/octet-stream') ? 'audio/mp4' : undefined);
  return mime && validUploadSize(mime, file.size) ? mime : undefined;
}

export function upload(file: File, source: Source) {
  const mime = uploadMime(file);
  if (!mime) throw new ActionValidationError();
  let stageId = crypto.randomUUID();
  let intent: { upload_id: string; expires_at: string } | undefined;
  let operation_id = crypto.randomUUID();
  let digest: string | undefined;

  // A lost finalize response must replay the same operation and upload ID.
  // No file bytes, credentials or presigned addresses enter durable storage.
  return async (client: Client, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!intent) {
      digest ??= Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())),
        byte => byte.toString(16).padStart(2, '0')).join('');
      signal.throwIfAborted();
      const stage = await client.invoke('media_stage', {
        operation_id: stageId, sha256: digest, mime, size: file.size,
      }).catch(error => {
        if (error instanceof ActionError && error.status === 404) stageId = crypto.randomUUID();
        throw error;
      });
      const url = new URL(stage.put_url);
      if (url.protocol !== 'https:' || !/^[0-9a-f]{32}\.r2\.cloudflarestorage\.com$/.test(url.host)
        || url.username || url.password || Date.parse(stage.expires_at) <= Date.now()) {
        stageId = crypto.randomUUID();
        throw new ActionValidationError();
      }
      const response = await fetch(url, { method: 'PUT', body: file, headers: stage.headers, signal,
        redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
      // A retried conditional PUT can find its own previous bytes. Finalize
      // performs the authoritative pinned digest/size/type verification.
      if (!response.ok && response.status !== 412) {
        stageId = crypto.randomUUID();
        throw Error('Upload failed');
      }
      intent = { upload_id: stage.upload_id, expires_at: stage.expires_at };
    }
    signal.throwIfAborted();
    try {
      return await client.invoke('media_finalize', { ...source, operation_id, upload_id: intent.upload_id });
    } catch (error) {
      // Time alone cannot tell a lost receipt from an expired upload.
      if (error instanceof ActionError && error.status === 404 && Date.parse(intent.expires_at) <= Date.now()) {
        stageId = crypto.randomUUID();
        operation_id = crypto.randomUUID();
        intent = undefined;
      }
      throw error;
    }
  };
}
