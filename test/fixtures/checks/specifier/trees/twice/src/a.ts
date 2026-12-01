import { query } from '@lib/db';

const again = require('@lib/db');

export const users = query('select 1');
export const more = again.query('select 2');
