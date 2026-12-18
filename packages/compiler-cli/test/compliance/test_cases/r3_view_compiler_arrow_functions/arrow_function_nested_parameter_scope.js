import { Component } from "@angular/core";
import * as i0 from "@angular/core";
const arrowFn0 = (ctx, view) => () => [(item => item)("inner"), ctx.item];
const arrowFn1 = (ctx, view) => () => [(item => item)("first"), (() => ctx.item)()];
const arrowFn2 = (ctx, view) => prefix => [(item => prefix + ":" + item)("inner"), ctx.item];
export class TestComp {
  item = "component";
  static ɵfac = function TestComp_Factory(__ngFactoryType__) {
    return new (__ngFactoryType__ || TestComp)();
  };
  static ɵcmp = /*@__PURE__*/ i0.ɵɵdefineComponent({
    type: TestComp,
    selectors: [["ng-component"]],
    decls: 1,
    vars: 6,
    template: function TestComp_Template(rf, ctx) {
      if (rf & 1) {
        i0.ɵɵtext(0);
      }
      if (rf & 2) {
        i0.ɵɵtextInterpolate3(
          " ",
          i0.ɵɵarrowFunction(3, arrowFn0, ctx)(),
          " ",
          i0.ɵɵarrowFunction(4, arrowFn1, ctx)(),
          " ",
          i0.ɵɵarrowFunction(5, arrowFn2, ctx)("p"),
          " "
        );
      }
    },
    encapsulation: 2
  });
}
(() => {
  (typeof ngDevMode === "undefined" || ngDevMode) &&
    i0.ɵsetClassMetadata(
      TestComp,
      [
        {
          type: Component,
          args: [
            {
              template: `
    {{ (() => [((item) => item)('inner'), item])() }}
    {{ (() => [((item) => item)('first'), (() => item)()])() }}
    {{ ((prefix) => [((item) => prefix + ':' + item)('inner'), item])('p') }}
  `
            }
          ]
        }
      ],
      null,
      null
    );
})();
(() => {
  (typeof ngDevMode === "undefined" || ngDevMode) &&
    i0.ɵsetClassDebugInfo(TestComp, {
      className: "TestComp",
      filePath: "arrow_function_nested_parameter_scope.ts",
      lineNumber: 10
    });
})();
