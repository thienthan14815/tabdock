import { StepError } from '../errors.ts';
import { step, type StepResolver } from './shared.ts';

const NO_SECRET_STORE =
  'this server has no secret store and does not connect to a password manager. Pass credentials as variables of the request instead.';
const NO_CAPTCHA_SOLVING =
  'this server does not solve or bypass CAPTCHAs and is not connected to a solving service. Use liveURL to let a person complete the challenge.';

/**
 * Steps that exist in the schema so documents written for a hosted service still validate, but that
 * depend on a service this server does not have. Each one fails on its own; the rest of the
 * document runs.
 */
export const UNSUPPORTED_STEPS: Readonly<Record<string, string>> = {
  findSecrets: NO_SECRET_STORE,
  loadSecret: NO_SECRET_STORE,
  saveSecret: NO_SECRET_STORE,
  updateSecret: NO_SECRET_STORE,
  signInStatus: 'sign-in assistance is not part of this server.',
  solve: NO_CAPTCHA_SOLVING,
  solveImageCaptcha: NO_CAPTCHA_SOLVING,
  verify: 'this server takes no part in challenge or human verification.',
  proxy:
    'this server has no proxy network and cannot route single requests through a proxy. To send the whole browser through your own proxy, add the externalProxyServer query parameter to the request URL.',
  stopSessionRecording: 'session replay recording is not part of this server.',
};

export const unsupportedSteps: Record<string, StepResolver> = Object.fromEntries(
  Object.entries(UNSUPPORTED_STEPS).map(([name, reason]) => [
    name,
    step(() => {
      throw new StepError(`${name} is not available: ${reason}`);
    }),
  ]),
);
