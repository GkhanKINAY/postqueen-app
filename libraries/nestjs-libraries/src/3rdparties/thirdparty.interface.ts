import { Injectable } from '@nestjs/common';

export abstract class ThirdPartyAbstract<T = any> {
  abstract checkConnection(
    apiKey: string
  ): Promise<false | { name: string; username: string; id: string }>;
  /**
   * Makes what the integration makes from its form: the file's URL when it
   * is ready at once, or `{ jobId }` for work that takes minutes (a rendered
   * video), which the browser then asks `checkData` about until it is done.
   * `idempotencyKey` is the browser's, the same for a retry of one request,
   * for a platform that answers a retry with the first request's result.
   */
  abstract sendData(
    apiKey: string,
    data: T,
    idempotencyKey?: string
  ): Promise<string | { jobId: string }>;
  /**
   * One read of a job sendData started: `url` once its file is ready,
   * `error` when the platform failed it, neither while it is still being
   * made.
   */
  checkData?(
    apiKey: string,
    jobId: string
  ): Promise<{ url?: string; error?: string }>;
  [key: string]: ((apiKey: string, data?: any) => Promise<any>) | undefined;
}
export interface ThirdPartyParams {
  identifier: string;
  title: string;
  description: string;
  // where a connected integration shows up in the post editor
  position?: 'media' | 'media-library' | 'webhook';
  fields: {
    name: string;
    description: string;
    type: string;
    placeholder: string;
    validation?: RegExp;
  }[];
  // An integration installed on the other platform instead of connected here
  // with an API key: the list opens this link. undefined hides it
  installUrl?: () => string | undefined;
}

export function ThirdParty(params: ThirdPartyParams) {
  return function (target: any) {
    // Apply @Injectable decorator to the target class
    Injectable()(target);

    // Retrieve existing metadata or initialize an empty array
    const existingMetadata =
      Reflect.getMetadata('third:party', ThirdPartyAbstract) || [];

    // Add the metadata information for this method
    existingMetadata.push({ target, ...params });

    // Define metadata on the class prototype (so it can be retrieved from the class)
    Reflect.defineMetadata('third:party', existingMetadata, ThirdPartyAbstract);
  };
}
