"""Observable Laya 0.4.11 SDK boundary for runtime contract tests.

No model-accuracy or performance claims: delays are controlled protocol inputs.
The production Python worker, Node sidecar and SQLite controller are not mocked.
Both documented SDK entry points are supported so the contract does not depend
on a particular device or require a GPU/model download in the test runner.
"""
import json
import os
import sys
import time


def _event(method, **fields):
    with open(os.environ['NEHANDA_LAYA_TEST_LOG'], 'a', encoding='utf-8') as log:
        log.write(json.dumps({'method': method, 'pid': os.getpid(), **fields}) + '\n')


def _answers(state, questions):
    values = {
        'sufficient': 0.2, 'further_utility': 0.9, 'missing_required': 0.2,
        'contradiction': 0.1, 'need_semantic': 0.9, 'need_temporal': 0.1,
        'need_causal': 0.1, 'need_entity': 0.1, 'multi_hop': 0.2,
        'semantic_related': 0.8, 'causal_influence': 0.2,
        'entity_equivalent': 0.2, 'relevance': 0.9, 'relation_useful': 0.8,
        'novelty': 0.7, 'supports_evidence': 0.7,
    }
    if 'BEGIN_SIGNAL' in str(state):
        values['begin_signal'] = 0.9
    else:
        values['begin_signal'] = 0.1
    if 'END_SIGNAL' in str(state):
        values['end_signal'] = 0.9
    else:
        values['end_signal'] = 0.1
    if state == 'positive':
        values['probe'] = 0.9
    elif state == 'negative':
        values['probe'] = 0.1
    answers = {}
    for key, question in questions.items():
        if question['type'] == 'choice':
            answers[key] = {'choice': next(iter(question['criteria'])), 'confidence': 0.8}
        else:
            answers[key] = {'noul': values.get(key, 0.6)}
    return {'answers': answers, 'usage': {'input_tokens': len(str(state).split()), 'output_tokens': len(answers)}}


class Agent:
    def __init__(self, device=None):
        self.device = device or os.environ.get('NEHANDA_TEST_AUTO_DEVICE', 'cpu')
        self.cfg = {'max_len': 512, 'head_max_len': 192}
        _event('load', device=self.device, requested_device=device)

    def _work(self, state):
        _event('work_start', state=state)
        if state == '__busy__':
            time.sleep(0.65)
        elif state == '__timeout__':
            time.sleep(2.5)
        elif state == '__diagnostics__':
            print('[fixture] checkpoint diagnostic', file=sys.stderr, flush=True)
            print('x' * (256 * 1024), file=sys.stderr, flush=True)
        _event('work_end', state=state)

    def _visible_state(self, state, kwargs):
        # Deterministic SDK-boundary token fixture, not the real tokenizer.
        # The documented single-window API reserves space for question tokens.
        limit = kwargs.get('max_len', self.cfg['max_len']) - kwargs.get('head_max_len', self.cfg['head_max_len'])
        return ' '.join(str(state).split()[:max(0, limit)])

    def predict(self, state, questions, **kwargs):
        _event('predict_start', state=state, questions=questions, kwargs=kwargs, device=self.device)
        self._work(state)
        return _answers(self._visible_state(state, kwargs), questions)

    def predict_batch(self, states, questions, **kwargs):
        _event('predict_batch', states=states, questions=questions, kwargs=kwargs, device=self.device)
        for state in states:
            self._work(state)
        return [_answers(self._visible_state(state, kwargs), questions) for state in states]

    def predict_long(self, state, questions, **kwargs):
        _event('predict_long', state=state, questions=questions, kwargs=kwargs, device=self.device)
        self._work(state)
        return _answers(state, questions)


def load(checkpoint, device=None, **kwargs):
    if os.environ.get('NEHANDA_TEST_LAYA_LOAD_FAILURE') == '1':
        raise RuntimeError('fixture checkpoint unavailable')
    _event('load_checkpoint', checkpoint=checkpoint)
    return Agent(device)


class Router:
    def __init__(self, device=None, **kwargs):
        if os.environ.get('NEHANDA_TEST_LAYA_LOAD_FAILURE') == '1':
            raise RuntimeError('fixture checkpoint unavailable')
        self.agent = Agent(device)

    def predict(self, state, questions, model=None, **kwargs):
        return self.agent.predict(state, questions, **kwargs)

    def predict_long(self, state, questions, model=None, **kwargs):
        return self.agent.predict_long(state, questions, **kwargs)

    def predict_batch(self, requests, **kwargs):
        _event('router_batch', requests=requests, kwargs=kwargs)
        results = []
        # A real Router groups equal schemas, preserving original request order.
        groups = {}
        for i, request in enumerate(requests):
            key = json.dumps(request['questions'], sort_keys=True)
            groups.setdefault(key, []).append((i, request))
        by_index = {}
        for group in groups.values():
            states = [request['state'] for _, request in group]
            batch = self.agent.predict_batch(states, group[0][1]['questions'], **kwargs)
            by_index.update((i, result) for (i, _), result in zip(group, batch))
        for i in range(len(requests)):
            results.append(by_index[i])
        return results
