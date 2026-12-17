export const calls = {};

export function select(options) {
  calls.select = options;
  options.output.write('frame-a');
  options.output.write('frame-b');
  return 'selected';
}

export function text(options) {
  calls.text = options;
  return 'typed';
}

export const log = { warn() {} };
export const isCancel = () => false;
