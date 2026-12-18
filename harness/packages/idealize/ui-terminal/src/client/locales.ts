/** `idealize-terminal` namespace dictionaries: the terminal view. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'view.terminal': '终端',
  'terminal.connecting': '正在打开终端…',
  'terminal.exited': '终端已退出。',
  'terminal.restart': '再开一个',
  'terminal.error': '无法打开终端',
  'terminal.noPrompts': '无权限提示运行',
  'terminal.noPrompts.detail': '此聊天中的智能体编辑文件、运行命令前不会征求同意。',
  'terminal.limit.session': 'Claude 已达到 5 小时用量上限。',
  'terminal.limit.week': 'Claude 已达到本周用量上限。',
  'terminal.limit.any': 'Claude 已达到用量上限。',
  'terminal.limit.at': '{time} 重置，届时此聊天会自动继续。',
  'terminal.limit.later': '重置后此聊天会自动继续。',
  'terminal.limit.reset': '上限已重置。此聊天会自动继续，你也可以发消息让它继续。',
} as const

/** English dictionary. */
export const en: Record<TerminalKey, string> = {
  'view.terminal': 'Terminal',
  'terminal.connecting': 'Opening the terminal…',
  'terminal.exited': 'The shell has ended.',
  'terminal.restart': 'Open another',
  'terminal.error': 'The terminal could not open',
  'terminal.noPrompts': 'Runs without permission prompts',
  'terminal.noPrompts.detail': 'The agent in this chat edits files and runs commands without asking first.',
  'terminal.limit.session': 'Claude has reached its 5-hour limit.',
  'terminal.limit.week': 'Claude has reached its weekly limit.',
  'terminal.limit.any': 'Claude has reached its usage limit.',
  'terminal.limit.at': 'It resets {time}. This chat carries on by itself then.',
  'terminal.limit.later': 'This chat carries on by itself once the limit resets.',
  'terminal.limit.reset': 'The limit has reset. This chat carries on by itself, or send a message to carry on.',
}

/** Keys of this plugin's dictionary. */
export type TerminalKey = keyof typeof zh

/** Dictionary namespace owned by this plugin. */
export const NS = 'idealize-terminal'
