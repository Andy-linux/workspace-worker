import fs from "node:fs";
import { parse } from "smol-toml";
const c=parse(fs.readFileSync(process.argv[2],"utf8"));
console.log(JSON.stringify({host:c.worker?.control_host??"127.0.0.1",port:c.worker?.control_port??8788,state:c.logging.state_dir}));
