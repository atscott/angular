import {Component} from '@angular/core';

@Component({
  template: `
    {{ (() => [((item) => item)('inner'), item])() }}
    {{ (() => [((item) => item)('first'), (() => item)()])() }}
    {{ ((prefix) => [((item) => prefix + ':' + item)('inner'), item])('p') }}
  `,
})
export class TestComp {
  item = 'component';
}
