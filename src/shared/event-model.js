import { faker } from '@faker-js/faker/locale/en_US';
globalThis.__mkEventFaker = faker;
import '../../event-model.js';

const EventModel = globalThis.EventModel;

if (!EventModel) {
  throw new Error('EventModel failed to initialize from legacy module.');
}

export default EventModel;
