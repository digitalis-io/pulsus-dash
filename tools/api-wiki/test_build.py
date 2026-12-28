"""Tests of the wiki's pages (docs/development/build-and-ci.md): the links above all."""
import importlib.util
import re
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("api_wiki_build", HERE / "build.py")
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)

HOME = "# The API\n\nSee [One](one.md) and [Two](two.md#a-part).\n"
ONE = "# First page: one\n\n## `Code` & more\n\n[self](#code--more) [two](two.md) [out](https://a.example.com/x.md) [file](../../api/spec.yaml#L3)\n"
TWO = "<!-- a note -->\n\n# Two\n\n## A part\n\n`[no](one.md)` and [`yes`](one.md#code--more)\n\n```sh\necho '[no](one.md)'\n```\n"


class Tree(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / "repo"
        self.out = Path(tmp.name) / "wiki"
        (self.root / "docs/api").mkdir(parents=True)
        (self.root / "api").mkdir()
        (self.root / "api/spec.yaml").write_text("x\n")
        self.put("README.md", HOME)
        self.put("one.md", ONE)
        self.put("two.md", TWO)

    def put(self, name, text):
        (self.root / "docs/api" / name).write_text(text)

    def refused(self, part):
        with self.assertRaises(build.Refused) as e:
            build.build(self.root)
        self.assertIn(part, str(e.exception))

    def test_names_links_and_sidebar(self):
        files = build.build(self.root)
        self.assertEqual(sorted(files), ["First-page-one.md", "Home.md", "Two.md", "_Sidebar.md"])
        self.assertIn("# The API\n", files["Home.md"])
        self.assertIn("See [One](First-page-one) and [Two](Two#a-part).", files["Home.md"])
        one = files["First-page-one.md"]
        self.assertIn("[self](#code--more) [two](Two) [out](https://a.example.com/x.md) "
                      f"[file]({build.REPOSITORY}/blob/main/api/spec.yaml#L3)", one)
        self.assertNotIn("# First page", one)
        self.assertIn(f"[`docs/api/one.md`]({build.REPOSITORY}/blob/main/docs/api/one.md)", one)
        two = files["Two.md"]
        self.assertIn("`[no](one.md)` and [`yes`](First-page-one#code--more)", two)
        self.assertIn("echo '[no](one.md)'", two)
        self.assertNotIn("a note", two)
        self.assertTrue(files["_Sidebar.md"].endswith("**[The API](Home)**\n\n- [First page: one](First-page-one)\n- [Two](Two)\n"))

    def test_refuses_broken_links(self):
        self.put("one.md", ONE + "[gone](three.md)\n")
        self.refused("one.md: no such file: three.md")
        self.put("one.md", ONE + "[gone](two.md#nothing)\n")
        self.refused("one.md: no such heading: two.md#nothing")
        self.put("one.md", ONE + "[gone](../../../outside.md)\n")
        self.refused("no such file")
        self.put("one.md", ONE + "![picture](../../api/spec.yaml)\n")
        self.refused("a picture")

    def test_refuses_a_page_that_nothing_leads_to(self):
        self.put("three.md", "# Three\n")
        self.refused("README.md doesn't link to three.md")

    def test_refuses_pages_without_or_with_one_title(self):
        self.put("two.md", "No title\n")
        self.refused("two.md: the page doesn't begin with a title")
        self.put("two.md", TWO.replace("# Two", "# First page one"))
        self.refused("two pages would be First-page-one.md")

    def test_write_keeps_what_is_not_its_own(self):
        files = build.build(self.root)
        self.out.mkdir()
        (self.out / "Mine.md").write_text("by hand\n")
        (self.out / "Old.md").write_text(build.MARK + "\n")
        build.write(self.out, files)
        build.write(self.out, files)
        self.assertEqual(sorted(p.name for p in self.out.iterdir()), sorted([*files, "Mine.md"]))
        (self.out / "Two.md").write_text("by hand\n")
        with self.assertRaises(build.Refused):
            build.write(self.out, files)
        self.assertEqual((self.out / "Two.md").read_text(), "by hand\n")


class Guide(unittest.TestCase):
    """The guide itself: every link of the wiki's pages leads somewhere."""

    def test_links(self):
        files = build.build()
        self.assertGreater(len(files), 5)
        for name, text in files.items():
            for m in build.links(text):
                target = m[3]
                if target.startswith(build.REPOSITORY + "/"):
                    path = re.sub(r"^/(blob|tree)/main/", "", target[len(build.REPOSITORY):]).partition("#")[0]
                    self.assertTrue((build.ROOT / path).exists(), f"{name}: {target}")
                    continue
                if target.startswith("https://"):
                    continue
                page, _, anchor = target.partition("#")
                self.assertIn((page or name.removesuffix(".md")) + ".md", files, f"{name}: {target}")
                if anchor:
                    self.assertIn(anchor, build.anchors(files[(page or name.removesuffix(".md")) + ".md"]), f"{name}: {target}")


if __name__ == "__main__":
    unittest.main()
