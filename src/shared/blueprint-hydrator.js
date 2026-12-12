import { faker } from '@faker-js/faker/locale/en_US';
globalThis.__mkEventFaker = faker;
import '../../blueprint-hydrator.js';

const BlueprintHydrator = globalThis.BlueprintHydrator;

if (!BlueprintHydrator) {
  throw new Error('BlueprintHydrator failed to initialize from legacy module.');
}

export default BlueprintHydrator;
