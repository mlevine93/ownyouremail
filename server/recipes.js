// Starting points for common automations. The copy is placeholder text on purpose: replace it with your own words.
const email = (name, subject, lines, button, url = '{{ brand.website }}') => ({
  type: 'email', name, subject, preheader: '', mode: 'blocks',
  blocks: [
    { type: 'text', text: lines.join('\n\n') },
    ...(button ? [{ type: 'button', label: button, url, align: 'left' }] : []),
  ],
});
const wait = (amount, unit = 'days') => ({ type: 'delay', amount, unit });

export const RECIPES = [
  {
    key: 'welcome', name: 'Welcome series', about: 'Three emails after someone joins a list: right away, day 3, day 5.',
    build: () => ({
      name: 'Welcome series', kind: 'marketing', trigger: { type: 'list_join', list_id: 0 }, reentry: 'once',
      steps: [
        email('Welcome', 'Welcome to {{ brand.name }}', ['Hi {{ first_name|default:"there" }},', '[Write your welcome note here.]'], 'Visit the site'),
        wait(3), email('What to expect', '[Subject for email 2]', ['[Tell them what they will get from you and how often.]']),
        wait(2), email('Answer the big question', '[Subject for email 3]', ['[Answer the question people ask most before buying.]'], 'Take a look'),
      ],
    }),
  },
  {
    key: 'after-event', name: 'Follow up after an event', about: 'One email an hour after something happens, such as an order shipping.',
    build: () => ({
      name: 'Follow up after an event', kind: 'transactional', trigger: { type: 'event', event: '' }, reentry: 'always',
      steps: [wait(1, 'hours'), email('Follow up', '[Subject]', ['Hi {{ first_name|default:"there" }},', '[Say what just happened and what comes next.]'])],
    }),
  },
  {
    key: 'abandoned', name: 'Abandoned checkout', about: 'Two reminders after "Started Checkout", stopped the moment they order. With Shopify connected, the button goes back to their own cart.',
    build: () => ({
      name: 'Abandoned checkout', kind: 'marketing', trigger: { type: 'event', event: 'Started Checkout' }, reentry: 'one_at_a_time', exit_event: 'Placed Order',
      steps: [
        wait(1, 'hours'), email('Reminder 1', 'Still thinking it over?', ['Hi {{ first_name|default:"there" }},', 'You left {{ event.items|default:"a few things" }} in your cart.', '[Remind them why they wanted it.]'], 'Finish checking out', '{{ event.checkout_url }}'),
        wait(1), email('Reminder 2', '[Subject for the last reminder]', ['[One more reason to finish, or an answer to the usual hesitation.]'], 'Finish checking out', '{{ event.checkout_url }}'),
      ],
    }),
  },
  {
    key: 'browse', name: 'Browsed but did not buy',
    about: 'One email 4 hours after someone who came from your emails looks at a product, unless they ordered or started checking out. At most one a week per person. Needs the product-view script on your site.',
    build: () => ({
      // No exit on "Placed Order": the check below already skips buyers, and leaving early would end the week-long quiet spell.
      name: 'Browsed but did not buy', kind: 'marketing', trigger: { type: 'event', event: 'Viewed Product' }, reentry: 'one_at_a_time',
      steps: [
        wait(4, 'hours'),
        { type: 'split', rules: { match: 'all', conditions: [
          { type: 'event', name: 'Placed Order', op: 'never', days: 1 },
          { type: 'event', name: 'Started Checkout', op: 'never', days: 1 },
        ] },
        yes: [
          { type: 'email', name: 'Still looking', subject: 'Still thinking about {{ event.name|default:"it" }}?', preheader: '', mode: 'blocks', blocks: [
            { type: 'text', text: 'Hi {{ first_name|default:"there" }},\n\nYou were looking at {{ event.name|default:"something of ours" }}.\n\n[Add one line on why people love it, or answer the usual question before buying.]' },
            { type: 'image', src: '{{ event.image }}', alt: '{{ event.name }}', href: '{{ event.url }}', width: 320, align: 'left' },
            { type: 'button', label: 'Take another look', url: '{{ event.url }}', align: 'left' },
          ] },
          // Waiting here keeps this person in the automation for a week, so more browsing does not send more email.
          wait(7),
        ],
        no: [] },
      ],
    }),
  },
  {
    key: 'back-in-stock', name: 'Back in stock',
    about: 'Switching this on adds an "Email me when it\'s back" button to sold-out products on your Shopify store. When Shopify says the item is in stock again, everyone who asked gets one email. Needs Shopify connected with products allowed, and the site script on your shop.',
    build: () => ({
      name: 'Back in stock', kind: 'marketing', trigger: { type: 'event', event: 'Back in Stock' }, reentry: 'always',
      steps: [
        { type: 'email', name: 'It is back', subject: '{{ event.name|default:"It" }} is back in stock', preheader: '', mode: 'blocks', blocks: [
          { type: 'text', text: 'Hi {{ first_name|default:"there" }},\n\nYou asked us to tell you when {{ event.name|default:"this" }} was back. It is in stock now.\n\n[Add a line on how fast it sold out last time, if that is true.]' },
          { type: 'image', src: '{{ event.image }}', alt: '{{ event.name }}', href: '{{ event.url }}', width: 320, align: 'left' },
          { type: 'button', label: 'Get it now', url: '{{ event.url }}', align: 'left' },
        ] },
      ],
    }),
  },
  {
    key: 'thank-you', name: 'Thank you after an order', about: 'One email two days after "Placed Order". Every order gets its own.',
    build: () => ({
      name: 'Thank you after an order', kind: 'marketing', trigger: { type: 'event', event: 'Placed Order' }, reentry: 'always',
      steps: [wait(2), email('Thank you', 'Thanks for your order', ['Hi {{ first_name|default:"there" }},', 'Thanks for ordering {{ event.items|default:"from us" }}.', '[Tell them how to get the most out of it, or what people usually pair it with.]'], 'Shop again')],
    }),
  },
  {
    key: 'winback-orders', name: 'Win-back after 60 days', about: 'One email when someone has not ordered for 60 days. A new order starts the clock again.',
    build: () => ({
      name: 'Win-back after 60 days', kind: 'marketing', trigger: { type: 'event', event: 'Placed Order' }, reentry: 'always', exit_event: 'Placed Order',
      steps: [wait(60), email('We miss you', '[Subject]', ['Hi {{ first_name|default:"there" }},', '[Say what is new since their last order.]'], 'See what is new')],
    }),
  },
  {
    key: 'winback', name: 'Win-back after cancelling', about: 'One email to people who cancelled a subscription, a week later.',
    build: () => ({
      name: 'Win-back after cancelling', kind: 'marketing', trigger: { type: 'event', event: 'Cancelled Subscription' }, reentry: 'once',
      steps: [wait(7), email('Come back', '[Subject]', ['Hi {{ first_name|default:"there" }},', '[Say what has changed since they left.]'], 'Come back')],
    }),
  },
  { key: 'blank', name: 'Start from scratch', about: 'An empty automation.', build: () => ({ name: 'New automation', kind: 'marketing', trigger: {}, reentry: 'once', steps: [] }) },
];
