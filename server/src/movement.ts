import { CHUNK_WIDTH } from '@shared/constants';
import { getMaxDepth } from '@shared/equipment';
import type { PlayerState } from '@shared/types';
import { isValidCoordinate } from '@shared/validation';

// A stationary report is valid even at spawn. A step also needs an open destination.
export function movement(state: PlayerState, x: number, y: number) {
  if (!isValidCoordinate(x, y) || x >= CHUNK_WIDTH || y > getMaxDepth(state.equipment.helmet))
    return 'invalid';
  const distance = Math.abs(x - state.position.x) + Math.abs(y - state.position.y);
  return distance === 0 ? 'stationary' : distance === 1 ? 'step' : 'invalid';
}
