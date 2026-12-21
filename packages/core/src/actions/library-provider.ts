import type { ActionAuthContext } from './contract.ts';

export interface UploadIntent {
  tenantId: string;
  uploadId: string;
  sha256: string;
  size: number;
  mime: string;
  expiresAt: string;
}
export interface PrivateAsset {
  tenantId: string;
  sha256: string;
  mime: string;
}
export type EmbeddingModel = '@cf/google/embeddinggemma-2' | '@cf/baai/bge-m3';
/** Invoke after all asynchronous preparation, immediately before external dispatch. */
type AuthorizeDispatch = () => Promise<void>;
export interface LibraryProvider {
  playbooksEnabled?(auth: ActionAuthContext): Promise<boolean>;
  canExecutePlaybooks?(auth: ActionAuthContext): Promise<boolean>;
  enabled(): boolean;
  /** Live independent consent checks. Missing callbacks deny. */
  consent?(auth: ActionAuthContext): Promise<boolean>;
  admin?(auth: ActionAuthContext): Promise<boolean>;
  sign?(intent: UploadIntent): Promise<{ put_url: string; headers: Record<string, string> }>;
  /** Verify and promote pinned bytes to immutable tenant/digest storage. */
  finalize?(intent: UploadIntent): Promise<void>;
  /** Authenticated Worker route only. Reauthorize via store.resolveMedia on GET. */
  read?(
    asset: PrivateAsset & { entityId: string; variant: MediaVariant },
  ): Promise<{ url: string; mime: string }>;
  storeSvg?(asset: PrivateAsset, svg: string): Promise<void>;
  transcribe?(asset: PrivateAsset, authorize: AuthorizeDispatch): Promise<{ text: string; language: string }>;
  visual?(
    asset: PrivateAsset,
    authorize: AuthorizeDispatch,
  ): Promise<{ palette: string[]; style: string; composition: string }>;
  distill?(
    turns: { id: string; role: string; text: string }[],
    authorize: AuthorizeDispatch,
  ): Promise<{ text: string; turn_ids: string[] }[]>;
  /** Provide only after recall gate passes. Images must be bounded derivatives. */
  embedding?: { model: EmbeddingModel; version: string; dimensions: 512 | 1024 };
  embed?(
    input: { text: string } | { image: PrivateAsset },
    model: EmbeddingModel,
    authorize: AuthorizeDispatch,
  ): Promise<number[]>;
  generate?(
    input: {
      tenantId: string;
      model: string;
      prompt: string;
      canary: boolean;
      maxCostMicros: number;
      jobId: string;
    },
    authorize: AuthorizeDispatch,
  ): Promise<{
    sha256: string;
    httpStatus: number;
    transparent: boolean;
    latencyMs: number;
    quality: number;
    costMicros: number;
  }>;
}
export type MediaVariant = 'original' | 'webp' | 'avif' | 'candy';
