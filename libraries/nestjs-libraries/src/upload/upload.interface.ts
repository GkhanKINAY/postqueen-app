import { Readable } from 'stream';
import type { SimpleUploadLimits } from '@gitroom/nestjs-libraries/upload/uploaded.file';

export interface IUploadProvider {
  /**
   * Copies a data URL or a public https URL into storage. A picture unless
   * `limits` says otherwise (SIMPLE_UPLOAD_PICTURE, SIMPLE_UPLOAD_VIDEO).
   */
  uploadSimple(path: string, limits?: SimpleUploadLimits): Promise<string>;
  uploadFile(file: Express.Multer.File): Promise<any>;
  /**
   * The stored file as a stream, by the URL that was saved on its media row.
   * What the normalizer reads an upload back through: it runs on a worker
   * that may have no disk in common with the API, and the bucket is private.
   */
  readFile(path: string): Promise<Readable>;
  /** Deletes by the same saved URL; a file that is already gone is not an error. */
  removeFile(path: string): Promise<void>;
  /**
   * Whether a saved URL names a file this storage wrote, under the address it
   * serves them from. The account purge removes nothing else, so a link to
   * another host is never taken for one of ours.
   */
  isOwnFile(path: string): boolean;
  // Presigned URLs, so another service (the clipping processor, the
  // transcriber) reads or writes one key without the bucket's credentials;
  // only cloud storage can mint them
  signDownloadUrl?(fileName: string): Promise<string>;
  signUploadUrl?(fileName: string, contentType: string): Promise<string>;
  // Public URL of a key the clipping processor wrote through a presigned upload
  publicUrl?(fileName: string): string;
  // A small text file (a transcript) under a key both sides know, where
  // uploadSimple would pick a random one. It is read back with readFile
  writeFile?(
    fileName: string,
    body: string,
    contentType: string
  ): Promise<void>;
}
