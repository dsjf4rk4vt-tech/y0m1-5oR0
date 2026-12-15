"""
「まだ書き出していない記録・お気に入り」を覚えておく機能(Web版の「未書き出し:あり/なし」)。

ブラウザ内の記録は、閲覧データを消すと消えてしまう。書き出したファイルに入っていない
変更があるかどうかを、画面の左下にいつも出しておくために使う。

考え方:
  ・記録・お気に入りを作る/書き換えるたびに、そのIDに「変更の通し番号」を付けて覚える。
  ・書き出しが終わったら、書き出した時点の通し番号までのものを「書き出し済み」にする
    (書き出している間に新しく変わったものは、未書き出しのまま残る)。
  ・消したものは、失う心配がないので数えない。
  ・設定と速さの表は、読み上げのたびに変わって「あり」のままになるので数えない
    (書き出した日時だけを覚える)。

このファイルは画面表示に一切依存しない。エラーは例外としてそのまま呼び出し元に伝える。
"""

import os
import json
from datetime import datetime

import records_store
import favorites_store


BASE_DIR=os.path.dirname(os.path.abspath(__file__))
STATE_PATH=os.path.join(BASE_DIR,"export_state.json")

FORMAT_VERSION=1

#書き出すものの種類
RECORDS="records"
FAVORITES="favorites"
SETTINGS="settings"
ALL_KINDS=(RECORDS,FAVORITES,SETTINGS)


def _existing_ids(kind):
    """今ある記録(ファイル名)・お気に入り(ID)の一覧"""
    if kind==RECORDS:
        return [name for name in os.listdir(records_store.RECORDS_DIR) if name.endswith(".json")]
    return [favorite["id"] for favorite in favorites_store._read_all()["favorites"]]


def _new_state():
    """覚えがないとき(この機能を初めて使うとき)の状態。
    今あるものが書き出し済みかは分からないので、すべて未書き出しとして始める。"""
    return {
        "format_version":FORMAT_VERSION,
        "revision":1,
        "changed":{
            RECORDS:{item_id:1 for item_id in _existing_ids(RECORDS)},
            FAVORITES:{item_id:1 for item_id in _existing_ids(FAVORITES)},
        },
        "exported_at":{},   #種類 -> 最後に書き出した日時
    }


def _read():
    try:
        with open(STATE_PATH,"r",encoding="utf-8") as f:
            state=json.load(f)
        if (isinstance(state["revision"],int) and isinstance(state["exported_at"],dict)
                and all(isinstance(state["changed"][kind],dict) for kind in (RECORDS,FAVORITES))):
            return state
    except (OSError,ValueError,KeyError,TypeError):
        pass
    state=_new_state()
    _write(state)
    return state


def _write(state):
    """書き込み途中で失敗しても元のファイルが壊れないよう、一時ファイル経由で保存する。"""
    temp_path=STATE_PATH+".tmp"
    with open(temp_path,"w",encoding="utf-8") as f:
        json.dump(state,f,ensure_ascii=False)
    os.replace(temp_path,STATE_PATH)


def prepare():
    """状態のファイルがなければ作る。記録を書き換える前に呼んでおく
    (書き換えたあとに作ると、取り込んだばかりの記録まで未書き出しに数えてしまうため)。"""
    _read()


def mark_changed(kind,item_id):
    """作った・書き換えたものを「未書き出し」にする。"""
    state=_read()
    state["revision"]+=1
    state["changed"][kind][item_id]=state["revision"]
    _write(state)


def forget(kind,item_id):
    """消したものを数えないようにする。未書き出しだったかどうかを返す(元に戻すときに使う)。"""
    state=_read()
    was_changed=state["changed"][kind].pop(item_id,None) is not None
    _write(state)
    return was_changed


def current_revision():
    return _read()["revision"]


def mark_exported(kinds,revision):
    """書き出しが終わった種類について、revisionまでの変更を「書き出し済み」にする。"""
    state=_read()
    now=datetime.now().isoformat(timespec="seconds")
    for kind in kinds:
        state["exported_at"][kind]=now
        if kind in state["changed"]:
            state["changed"][kind]={
                item_id:changed_at for item_id,changed_at in state["changed"][kind].items()
                if changed_at>revision
            }
    _write(state)


def get_status():
    """種類ごとの、全件数・未書き出しの件数・最後に書き出した日時(まだならNone)"""
    state=_read()
    status={}
    for kind in (RECORDS,FAVORITES):
        existing=set(_existing_ids(kind))
        status[kind]={
            "total":len(existing),
            "unexported":len(existing.intersection(state["changed"][kind])),
            "exported_at":state["exported_at"].get(kind),
        }
    status[SETTINGS]={"exported_at":state["exported_at"].get(SETTINGS)}
    return status
