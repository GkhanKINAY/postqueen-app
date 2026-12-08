import { raw } from 'express';
import { automationWebhooksEnabled } from '@gitroom/helpers/utils/automations.enabled';

// Runs on /public/automations (main.ts). Meta delivers many comments in one
// comment automation webhook: the bytes are kept as they came, the signature
// is checked over them and only then they are parsed. While comment
// automations are off nobody is listening, so nothing is buffered for an
// unauthenticated caller and the route refuses the request as it is.
// Wrapped, not registered directly: a json or urlencoded parser registered
// with app.use makes Nest skip its global one.
const parser = raw({ type: '*/*', limit: '5mb' });

export const automationsRawBody = (
  req: any,
  res: any,
  next: (err?: any) => void,
) => {
  if (!automationWebhooksEnabled()) {
    return next();
  }

  parser(req, res, (err?: any) => {
    if (!err && Buffer.isBuffer(req.body)) {
      req.rawBody = req.body;
    }
    next(err);
  });
};
