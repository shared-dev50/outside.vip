import { Router } from 'express';
import { handleSubmitContactForm } from './contact.controller.js';

export const contactRouter = Router();

contactRouter.post('/', handleSubmitContactForm);
