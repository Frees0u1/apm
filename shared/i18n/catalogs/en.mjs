// The English shared catalog for engine and board-server text (`kit.*` keys).
// A value is a string or a plural object ({ zero?, one?, two?, few?, many?, other }); `{name}` marks a value from `vars`.
export default {
  meta: { tag: "en", name: "English" },
  messages: {
    "kit.sample.title": "Engine",
    "kit.sample.greeting": "Hello, {name}",
    "kit.sample.items": { one: "{count} task", other: "{count} tasks" },
  },
};
