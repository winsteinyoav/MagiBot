import { ping } from './ping';
import { roll } from './roll';
import { invite } from './invite';
import { bugreport } from './bug';
import { randomfact } from './rfact';
import { salt } from './salt';
import { profile } from './profile';
import { joinsound } from './joinsound';
import { leavesound } from './leavesound';
import { info } from './info';
import { vote } from './vote';
import { help } from './help';
import { queue } from './queue';
import { music } from './music';
import { admin } from './admin/adminApplicationCommands';
import { MagibotSlashCommand } from '../types/command';

export const globalApplicationCommandsForEveryone: {
  [k: string]: MagibotSlashCommand;
} = {
  ping,
  roll,
  invite,
  bugreport,
  randomfact,
  salt,
  profile,
  joinsound,
  leavesound,
  music,
  info,
  vote,
  help,
};

export const globalApplicationCommandsForAdminsOnly: {
  [k: string]: MagibotSlashCommand;
} = {
  queue,
  admin,
};
export const globalApplicationCommands: { [k: string]: MagibotSlashCommand } = {
  ...globalApplicationCommandsForEveryone,
  ...globalApplicationCommandsForAdminsOnly,
};

export const guildApplicationCommands: { [k: string]: MagibotSlashCommand } = {
  // TODO do we ever need this?
};
