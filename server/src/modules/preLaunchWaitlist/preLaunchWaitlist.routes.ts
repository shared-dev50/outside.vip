import { Router } from 'express';
import {
  handleConfirmPreLaunchUnsubscribe,
  handleInspectPreLaunchUnsubscribe,
} from './preLaunchWaitlist.controller.js';

export const preLaunchWaitlistRouter = Router();

preLaunchWaitlistRouter.get('/unsubscribe', handleInspectPreLaunchUnsubscribe);
preLaunchWaitlistRouter.post('/unsubscribe', handleConfirmPreLaunchUnsubscribe);
