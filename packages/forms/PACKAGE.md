IMPORTANT: Reactive and template-driven forms in `@angular/forms` are in maintenance mode. They are not deprecated or scheduled for removal, so existing applications do not need to migrate. We will continue to keep them working across releases with security updates and critical functional fixes, but we will not be accepting new features or non-critical bug fixes. For new development, we recommend using [Signal Forms](https://angular.dev/guide/forms/signals/overview) (`@angular/forms/signals`), which is actively maintained and interoperates with existing forms APIs.

Implements a set of directives and providers to communicate with native DOM elements when building forms
to capture user input.

Use this API to register directives, build form and data models, and provide validation to your forms. Validators can
be synchronous or asynchronous depending on your use case. You can also extend the built-in functionality
provided by forms in Angular by using the interfaces and tokens to create custom validators and input elements.

Angular forms allow you to:

- Capture the current value and validation status of a form.
- Track and listen for changes to the form's data model.
- Validate the correctness of user input.
- Create custom validators and input elements.

You can build forms in one of three ways:

- _Reactive forms_ use existing instances of a `FormControl` or `FormGroup` to build a form model. This form
  model is synced with form input elements through directives to track and communicate changes back to the form model. Changes
  to the value and status of the controls are provided as observables.
- _Template-driven forms_ rely on directives such as `NgModel` and `NgModelGroup` create the form model for you,
  so any changes to the form are communicated through the template.
- _Signal forms_ use the `form()` function to build a form model from a signal that holds your data, with a
  `schema()` that declares validation and other logic. This form model is synced with form input elements
  through the `[formField]` directive. The value and status of the form are exposed as signals.

@see Find out more in the [Forms Overview](guide/forms).
