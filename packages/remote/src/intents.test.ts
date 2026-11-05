import { describe, expect, it } from 'vitest';
import { parseRemoteIntent } from './intents.ts';

describe('parseRemoteIntent', () => {
  it('普通文本 → task', () => {
    expect(parseRemoteIntent('修一下登录页')).toEqual({ kind: 'task', text: '修一下登录页' });
  });

  it('/new /pending /sessions /help /stop', () => {
    expect(parseRemoteIntent('/new').kind).toBe('new');
    expect(parseRemoteIntent('/pending').kind).toBe('pending');
    expect(parseRemoteIntent('/sessions').kind).toBe('sessions');
    expect(parseRemoteIntent('/help').kind).toBe('help');
    expect(parseRemoteIntent('/stop').kind).toBe('stop');
  });

  it('/new <项目别名> [任务] → 直接开新会话', () => {
    expect(parseRemoteIntent('/new codel')).toEqual({ kind: 'newTask', alias: 'codel', text: '' });
    expect(parseRemoteIntent('/new codel 修一下登录页')).toEqual({
      kind: 'newTask',
      alias: 'codel',
      text: '修一下登录页',
    });
  });

  it('/use 与 /switch 缺参 → unknown', () => {
    expect(parseRemoteIntent('/use').kind).toBe('unknown');
    expect(parseRemoteIntent('/switch').kind).toBe('unknown');
    expect(parseRemoteIntent('/use codel')).toEqual({ kind: 'use', alias: 'codel' });
    expect(parseRemoteIntent('/switch 2')).toEqual({ kind: 'switch', target: '2' });
  });

  it('/steer 保留整段文本', () => {
    expect(parseRemoteIntent('/steer 先别改测试')).toEqual({
      kind: 'steer',
      text: '先别改测试',
    });
  });

  it('/history 解析条数并封顶', () => {
    expect(parseRemoteIntent('/history')).toEqual({ kind: 'history', limit: 40 });
    expect(parseRemoteIntent('/history 10')).toEqual({ kind: 'history', limit: 10 });
    expect(parseRemoteIntent('/history 9999')).toEqual({ kind: 'history', limit: 200 });
  });

  it('未知命令 → unknown', () => {
    const r = parseRemoteIntent('/wat abc');
    expect(r.kind).toBe('unknown');
  });

  it('/rules 与 /rule add|rm', () => {
    expect(parseRemoteIntent('/rules')).toEqual({ kind: 'rules' });
    expect(parseRemoteIntent('/rule add project allow run_command')).toEqual({
      kind: 'ruleAdd',
      scope: 'project',
      effect: 'allow',
      toolName: 'run_command',
    });
    expect(parseRemoteIntent('/rule rm pr_1')).toEqual({ kind: 'ruleRemove', id: 'pr_1' });
    expect(parseRemoteIntent('/rule add project maybe x').kind).toBe('unknown');
  });

  it('/send 解析路径', () => {
    expect(parseRemoteIntent('/send dist/report.html')).toEqual({
      kind: 'send',
      path: 'dist/report.html',
    });
    expect(parseRemoteIntent('/send').kind).toBe('unknown');
  });
});
