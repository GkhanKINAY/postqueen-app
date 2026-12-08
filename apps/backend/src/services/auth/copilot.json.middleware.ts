import { HttpStatus } from '@nestjs/common';
import { Request, Response } from 'express';

// Runs before the JSON parser on every /copilot route (main.ts). CopilotKit
// reads the raw body itself and only looks for "application/json" anywhere in
// the content type, so `text/plain;application/json` would reach the agent
// from any site as a simple request (the visitor's cookie, no CORS
// preflight), and past the credits and thread checks in copilot.controller.ts,
// which read the parsed body that such a request never gets. A real JSON
// content type makes the browser ask CORS first.
export const copilotJsonOnly = (
  req: Request,
  res: Response,
  next: () => void
) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    res
      .status(HttpStatus.UNSUPPORTED_MEDIA_TYPE)
      .json({ message: 'Expected application/json' });
    return;
  }
  next();
};
