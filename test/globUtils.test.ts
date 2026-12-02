import * as assert from 'assert';
import { createGitignoreMatcher } from '../src/globUtils';

function root(content: string) {
    return createGitignoreMatcher([{ directory: '', content }]);
}

describe('.gitignore matching', () => {
    it('anchors rules containing a slash to their .gitignore directory', () => {
        const matcher = root('docs/generated.js\n/top.js');
        assert.strictEqual(matcher.ignores('docs/generated.js'), true);
        assert.strictEqual(matcher.ignores('nested/docs/generated.js'), false);
        assert.strictEqual(matcher.ignores('top.js'), true);
        assert.strictEqual(matcher.ignores('nested/top.js'), false);
    });

    it('ignores wildcard directory descendants but not same-named files', () => {
        const matcher = root('cache-*/\ntemp?/');
        assert.strictEqual(matcher.ignores('nested/cache-prod/a.js'), true);
        assert.strictEqual(matcher.ignores('cache-prod'), false);
        assert.strictEqual(matcher.ignores('temp1/a.js'), true);
    });

    it('supports character classes, globstars, and escaped literals', () => {
        const matcher = root('file[0-9].js\na/**/b.js\n\\#file\n\\!file\ntail\\ ');
        for (const file of ['file1.js', 'a/b.js', 'a/sub/b.js', '#file', '!file', 'tail ']) {
            assert.strictEqual(matcher.ignores(file), true, file);
        }
        for (const file of ['fileX.js', 'other/a/b.js', 'tail']) {
            assert.strictEqual(matcher.ignores(file), false, file);
        }
    });

    it('matches POSIX digit classes and a class containing only a closing bracket', () => {
        const matcher = root('[[:digit:]].js\n[]].js');
        assert.strictEqual(matcher.ignores('3.js'), true);
        assert.strictEqual(matcher.ignores('].js'), true);
        assert.strictEqual(matcher.ignores('a.js'), false);
    });

    it('does not re-include a file inside an excluded parent directory', () => {
        assert.strictEqual(root('vendor/\n!vendor/keep.js').ignores('vendor/keep.js'), true);
        const matcher = root('vendor/*\n!vendor/keep.js');
        assert.strictEqual(matcher.ignores('vendor/keep.js'), false);
        assert.strictEqual(matcher.ignores('vendor/drop.js'), true);
    });

    it('evaluates nested rules after their parents and only within their own directory', () => {
        const matcher = createGitignoreMatcher([
            { directory: 'app/sub', content: '!keep.log' },
            { directory: 'app', content: '!generated/\n/cache/\nlocal-*.js\n\n# comment\n\\!literal.js' },
            { directory: '', content: '*.log\napp/generated/' },
        ]);
        const cases = {
            'app/sub/keep.log': false, 'app/keep.log': true, 'other/sub/keep.log': true,
            'app/generated/file.js': false, 'app/cache/file.js': true, 'app/sub/cache/file.js': false,
            'app/sub/local-test.js': true, 'other/local-test.js': false,
            'app/!literal.js': true, 'other/!literal.js': false
        };
        for (const [file, expected] of Object.entries(cases)) {
            assert.strictEqual(matcher.ignores(file), expected, file);
        }
    });

    it('handles BOM and does not apply nested **/ to the containing directory', () => {
        const matcher = createGitignoreMatcher([{ directory: 'app', content: '\uFEFF**/\n!keep.js' }]);
        assert.strictEqual(matcher.ignores('app/keep.js'), false);
        assert.strictEqual(matcher.ignores('app/other.js'), false);
        assert.strictEqual(matcher.ignores('app/sub/keep.js'), true);
        assert.strictEqual(matcher.ignores('outside/sub/keep.js'), false);
    });

    it('treats glob characters in the containing directory name literally', () => {
        const matcher = createGitignoreMatcher([{ directory: 'app[1]', content: '*.js' }]);
        assert.strictEqual(matcher.ignores('app[1]/sub/file.js'), true);
        assert.strictEqual(matcher.ignores('app1/sub/file.js'), false);
    });
});
