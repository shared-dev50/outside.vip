import { Router } from 'express';
import {
  autocompletePlaces,
  getDetails,
  checkPlacesStatus,
} from './places.controller.js';
import { requireAuth, requireVerifiedEmail } from '../../middleware/auth.js';

export const placesRouter = Router();

placesRouter.get('/status', checkPlacesStatus);
placesRouter.get('/autocomplete', requireAuth, requireVerifiedEmail, autocompletePlaces);
placesRouter.get('/details/:placeId', requireAuth, requireVerifiedEmail, getDetails);
