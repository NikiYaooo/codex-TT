'use strict';

function isActiveWriterError(error) {
  const message = typeof error === 'string'
    ? error
    : (error && (error.message || error.error)) || '';
  return /already has an active writer|thread-store conflict|active writer/i.test(String(message));
}

module.exports = { isActiveWriterError };
